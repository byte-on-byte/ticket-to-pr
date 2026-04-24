import { createHmac, timingSafeEqual } from "node:crypto";

import { asc, eq } from "drizzle-orm";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

import type { Config } from "../config.js";
import { tenants, userTenantRoles, users } from "../db/schema.js";
import {
  type AdminActor,
  type TenantAdminRole,
  resolveOptionalTenantForActor,
  resolveTenantForActor,
} from "./authz.js";

const ADMIN_SESSION_COOKIE = "ttpr_admin_session";

type AdminSessionPayload = {
  email: string;
  iat: number;
};

declare module "fastify" {
  interface FastifyRequest {
    adminActor?: AdminActor;
  }
}

export class AdminAuthenticationError extends Error {
  readonly statusCode = 401;

  constructor(message = "Authentication required") {
    super(message);
    this.name = "AdminAuthenticationError";
  }
}

export class AdminCsrfError extends Error {
  readonly statusCode = 403;

  constructor(message = "Cross-site admin request blocked") {
    super(message);
    this.name = "AdminCsrfError";
  }
}

export function isAdminPath(url: string): boolean {
  return url === "/admin"
    || url.startsWith("/admin/")
    || url.startsWith("/api/admin/");
}

export function resolveAdminAuthMode(config: Config): "disabled" | "api_key" | "proxy_header" | "hybrid" {
  if (config.ADMIN_AUTH_MODE) {
    return config.ADMIN_AUTH_MODE;
  }

  if (config.ADMIN_API_KEY) {
    return "hybrid";
  }

  if (config.NODE_ENV === "production") {
    return "proxy_header";
  }

  return "disabled";
}

function parseCsv(value?: string | null): string[] {
  return (value ?? "")
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
}

function getSessionSecret(config: Config): string | null {
  return config.ADMIN_SESSION_SECRET ?? config.ENCRYPTION_KEY ?? null;
}

function getHeaderValue(request: FastifyRequest, headerName?: string): string | null {
  if (!headerName) return null;
  const value = request.headers[headerName.toLowerCase()];
  if (Array.isArray(value)) {
    return value[0]?.trim() || null;
  }
  return value?.trim() || null;
}

function signValue(secret: string, value: string): string {
  return createHmac("sha256", secret).update(value).digest("base64url");
}

export function createAdminSessionToken(payload: AdminSessionPayload, secret: string): string {
  const encodedPayload = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signature = signValue(secret, encodedPayload);
  return `${encodedPayload}.${signature}`;
}

export function verifyAdminSessionToken(token: string, secret: string): AdminSessionPayload | null {
  const [encodedPayload, signature] = token.split(".");
  if (!encodedPayload || !signature) {
    return null;
  }

  const expectedSignature = signValue(secret, encodedPayload);
  try {
    const matches = timingSafeEqual(
      Buffer.from(signature, "utf8"),
      Buffer.from(expectedSignature, "utf8"),
    );
    if (!matches) {
      return null;
    }
  } catch {
    return null;
  }

  try {
    return JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8")) as AdminSessionPayload;
  } catch {
    return null;
  }
}

function buildCookieOptions(config: Config) {
  return {
    path: "/",
    httpOnly: true,
    sameSite: "lax" as const,
    secure: config.NODE_ENV === "production",
    maxAge: 60 * 60 * 8,
  };
}

async function upsertAdminUser(
  db: NodePgDatabase<any>,
  options: {
    email: string;
    displayName?: string | null;
    isPlatformAdmin: boolean;
  },
): Promise<void> {
  await db
    .insert(users)
    .values({
      email: options.email,
      displayName: options.displayName ?? null,
      isPlatformAdmin: options.isPlatformAdmin,
      status: "active",
      lastAuthenticatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: users.email,
      set: {
        displayName: options.displayName ?? null,
        isPlatformAdmin: options.isPlatformAdmin,
        status: "active",
        lastAuthenticatedAt: new Date(),
        updatedAt: new Date(),
      },
    });
}

export async function loadAdminActorByEmail(
  db: NodePgDatabase<any>,
  email: string,
  authSource: AdminActor["authSource"],
): Promise<AdminActor | null> {
  const [user] = await db
    .select({
      id: users.id,
      email: users.email,
      displayName: users.displayName,
      isPlatformAdmin: users.isPlatformAdmin,
      status: users.status,
    })
    .from(users)
    .where(eq(users.email, email))
    .limit(1);

  if (!user || user.status !== "active") {
    return null;
  }

  const memberships = await db
    .select({
      tenantId: userTenantRoles.tenantId,
      role: userTenantRoles.role,
    })
    .from(userTenantRoles)
    .where(eq(userTenantRoles.userId, user.id))
    .orderBy(asc(userTenantRoles.tenantId));

  return {
    id: user.id,
    email: user.email,
    displayName: user.displayName ?? null,
    isPlatformAdmin: !!user.isPlatformAdmin,
    tenantRoles: memberships.map((entry) => ({
      tenantId: entry.tenantId,
      role: entry.role as TenantAdminRole,
    })),
    authSource,
  };
}

export async function listAccessibleTenantIds(
  db: NodePgDatabase<any>,
  actor: AdminActor,
): Promise<string[]> {
  if (actor.isPlatformAdmin) {
    const rows = await db
      .select({ tenantId: tenants.tenantId })
      .from(tenants)
      .where(eq(tenants.status, "active"))
      .orderBy(asc(tenants.tenantId))
      .limit(500);

    return rows.map((row) => row.tenantId);
  }

  return [...new Set(actor.tenantRoles.map((entry) => entry.tenantId))];
}

export function requireAdminActor(request: FastifyRequest): AdminActor {
  if (!request.adminActor) {
    throw new AdminAuthenticationError();
  }

  return request.adminActor;
}

export async function resolveAuthorizedTenantId(
  request: FastifyRequest,
  db: NodePgDatabase<any>,
  requestedTenantId?: string | null,
): Promise<string> {
  const actor = requireAdminActor(request);
  const accessibleTenantIds = await listAccessibleTenantIds(db, actor);
  return resolveTenantForActor({
    actor,
    requestedTenantId,
    accessibleTenantIds,
  });
}

export async function resolveAuthorizedTenantIdOrNull(
  request: FastifyRequest,
  db: NodePgDatabase<any>,
  requestedTenantId?: string | null,
): Promise<string | null> {
  const actor = requireAdminActor(request);
  const accessibleTenantIds = await listAccessibleTenantIds(db, actor);
  return resolveOptionalTenantForActor({
    actor,
    requestedTenantId,
    accessibleTenantIds,
  });
}

export function clearAdminSession(reply: FastifyReply, config: Config): void {
  reply.clearCookie(ADMIN_SESSION_COOKIE, buildCookieOptions(config));
}

function setAdminSession(
  reply: FastifyReply,
  config: Config,
  email: string,
): void {
  const secret = getSessionSecret(config);
  if (!secret) {
    throw new AdminAuthenticationError("ADMIN_SESSION_SECRET or ENCRYPTION_KEY is required for admin auth");
  }

  const token = createAdminSessionToken({
    email,
    iat: Date.now(),
  }, secret);

  reply.setCookie(ADMIN_SESSION_COOKIE, token, buildCookieOptions(config));
}

function resolvePlatformAdmin(config: Config, email: string): boolean {
  const admins = parseCsv(config.ADMIN_PLATFORM_ADMIN_EMAILS);
  return admins.includes(email.toLowerCase());
}

function isSafeAdminMethod(method: string): boolean {
  return ["GET", "HEAD", "OPTIONS"].includes(method.toUpperCase());
}

function resolveExpectedAdminOrigin(request: FastifyRequest, config: Config): string | null {
  if (config.SERVICE_BASE_URL) {
    try {
      return new URL(config.SERVICE_BASE_URL).origin;
    } catch {
      return null;
    }
  }

  const host = getHeaderValue(request, "x-forwarded-host") ?? getHeaderValue(request, "host");
  if (!host) {
    return null;
  }

  const protocol = getHeaderValue(request, "x-forwarded-proto") ?? "http";
  return `${protocol}://${host}`;
}

function resolveRequestOrigin(request: FastifyRequest): string | null {
  const explicitOrigin = getHeaderValue(request, "origin");
  if (explicitOrigin) {
    return explicitOrigin;
  }

  const referer = getHeaderValue(request, "referer");
  if (!referer) {
    return null;
  }

  try {
    return new URL(referer).origin;
  } catch {
    return null;
  }
}

function enforceAdminOriginProtection(
  request: FastifyRequest,
  config: Config,
): void {
  if (!request.url.startsWith("/api/admin/")) {
    return;
  }
  if (isSafeAdminMethod(request.method)) {
    return;
  }
  if (request.adminActor?.authSource !== "session") {
    return;
  }

  const expectedOrigin = resolveExpectedAdminOrigin(request, config);
  const requestOrigin = resolveRequestOrigin(request);
  if (!expectedOrigin || !requestOrigin || requestOrigin !== expectedOrigin) {
    throw new AdminCsrfError();
  }
}

async function resolveActorFromSession(
  request: FastifyRequest,
  config: Config,
  db: NodePgDatabase<any>,
): Promise<AdminActor | null> {
  const secret = getSessionSecret(config);
  const token = request.cookies?.[ADMIN_SESSION_COOKIE];
  if (!secret || !token) {
    return null;
  }

  const payload = verifyAdminSessionToken(token, secret);
  if (!payload?.email) {
    return null;
  }

  return loadAdminActorByEmail(db, payload.email, "session");
}

async function resolveActorFromProxyHeaders(
  request: FastifyRequest,
  reply: FastifyReply,
  config: Config,
  db: NodePgDatabase<any>,
): Promise<AdminActor | null> {
  const email = getHeaderValue(request, config.ADMIN_PROXY_EMAIL_HEADER)?.toLowerCase() ?? null;
  if (!email) {
    return null;
  }

  const displayName = getHeaderValue(request, config.ADMIN_PROXY_NAME_HEADER);
  const isPlatformAdmin = resolvePlatformAdmin(config, email);

  await upsertAdminUser(db, {
    email,
    displayName,
    isPlatformAdmin,
  });

  setAdminSession(reply, config, email);
  return loadAdminActorByEmail(db, email, "proxy_header");
}

function resolveActorFromApiKey(
  request: FastifyRequest,
  config: Config,
): AdminActor | null {
  if (!config.ADMIN_API_KEY) {
    return null;
  }

  const apiKey = getHeaderValue(request, "x-api-key");
  if (!apiKey || apiKey !== config.ADMIN_API_KEY) {
    return null;
  }

  return {
    id: "break-glass-api-key",
    email: "break-glass@local",
    displayName: "Break Glass",
    isPlatformAdmin: true,
    tenantRoles: [],
    authSource: "api_key",
  };
}

export async function authenticateAdminRequest(
  request: FastifyRequest,
  reply: FastifyReply,
  config: Config,
  db: NodePgDatabase<any>,
): Promise<void> {
  if (!isAdminPath(request.url)) {
    return;
  }

  const mode = resolveAdminAuthMode(config);
  if (mode === "disabled") {
    request.adminActor = {
      id: "dev-admin",
      email: "dev-admin@local",
      displayName: "Dev Admin",
      isPlatformAdmin: true,
      tenantRoles: [],
      authSource: "api_key",
    };
    return;
  }

  const viaApiKey = (mode === "api_key" || mode === "hybrid")
    ? resolveActorFromApiKey(request, config)
    : null;
  if (viaApiKey) {
    request.adminActor = viaApiKey;
    enforceAdminOriginProtection(request, config);
    return;
  }

  if (mode === "api_key") {
    throw new AdminAuthenticationError("Invalid or missing API key");
  }

  const sessionActor = await resolveActorFromSession(request, config, db);
  if (sessionActor) {
    request.adminActor = sessionActor;
    enforceAdminOriginProtection(request, config);
    return;
  }

  const proxyActor = await resolveActorFromProxyHeaders(request, reply, config, db);
  if (proxyActor) {
    request.adminActor = proxyActor;
    enforceAdminOriginProtection(request, config);
    return;
  }

  throw new AdminAuthenticationError();
}
