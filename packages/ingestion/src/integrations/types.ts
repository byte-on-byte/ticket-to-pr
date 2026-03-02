import type { FastifyInstance } from "fastify";

export type IntegrationId = "github" | "zendesk" | "gchat" | "slack" | "codex" | "claude_code" | "opencode" | "openai";

export type IntegrationCategory = "source" | "coding_agent";

export type ConnectionStatus =
  | "not_configured"
  | "configured"
  | "connected"
  | "disconnected"
  | "error";

export type SetupMethod = "oauth" | "manifest" | "api_key" | "file_upload" | "guided" | "device_code";

export interface ConfigField {
  key: string;
  label: string;
  type: "text" | "password" | "url" | "email";
  required: boolean;
  placeholder?: string;
  helpText?: string;
}

export interface IntegrationManifest {
  id: IntegrationId;
  name: string;
  description: string;
  icon: string;
  category: IntegrationCategory;
  setupMethods: SetupMethod[];
  configFields: ConfigField[];
  docsUrl?: string;
}

export interface HealthCheckResult {
  healthy: boolean;
  message: string;
  details?: Record<string, unknown>;
  checkedAt: string;
}

export interface AutomationResult {
  success: boolean;
  message: string;
  credentials?: Record<string, string>;
  manualSteps?: string[];
}

export interface IntegrationStatus {
  id: IntegrationId;
  manifest: IntegrationManifest;
  status: ConnectionStatus;
  lastHealthCheck?: HealthCheckResult;
  configuredAt?: string;
}

export interface IntegrationProvider {
  readonly manifest: IntegrationManifest;

  /** Boot provider with stored credentials. */
  initialize(credentials: Record<string, string>): Promise<void>;

  /** Register provider-specific routes (OAuth callbacks, file uploads, etc). */
  registerRoutes(app: FastifyInstance): void;

  /** Run health check against the connected service. */
  checkHealth(tenantId: string): Promise<HealthCheckResult>;

  /** Get OAuth authorization URL (if applicable). */
  getOAuthUrl?(tenantId: string, redirectUri: string): Promise<string | null>;

  /** Handle OAuth callback, return partial credentials. */
  handleOAuthCallback?(
    tenantId: string,
    code: string,
    state: string,
  ): Promise<Record<string, string>>;

  /** Run post-credential setup automation (e.g., create webhooks). */
  performSetupAutomation?(
    tenantId: string,
    credentials: Record<string, string>,
    baseUrl: string,
  ): Promise<AutomationResult>;

  /** Validate that credentials are correct and functional. */
  validateCredentials?(
    credentials: Record<string, string>,
  ): Promise<{ valid: boolean; error?: string }>;

  /** Tear down integration (revoke tokens, delete webhooks). */
  disconnect?(tenantId: string): Promise<void>;

  /** Reactivate a previously disconnected integration. */
  reconnect?(tenantId: string): Promise<void>;
}
