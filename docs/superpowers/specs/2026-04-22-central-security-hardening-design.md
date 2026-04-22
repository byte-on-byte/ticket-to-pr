# Central Deployment Security Hardening Design

## Goal

Define a security architecture and rollout plan that is strong enough for a central, org-operated `ticket-to-pr` deployment where one platform team deploys the service and many end users across one or more tenants use it through Slack, Google Chat, GitHub, and future sources.

This design is intentionally opinionated. It optimizes for strong default security, clear trust boundaries, auditable controls, and a deployment story that does not depend on "remember to put this behind something secure later."

## Scope

This design covers:

- admin UI and admin API authentication and authorization
- tenant isolation and object-level authorization
- webhook ingress security for Slack, Google Chat, GitHub, and Zendesk
- credential storage and secret-handling inside the ingestion and orchestrator services
- runtime isolation for Codex-backed agent execution
- observability and audit logging from a security perspective
- rollout phases and acceptance gates

This design does not attempt to solve:

- enterprise-wide IAM procurement
- legal/compliance policy authoring
- full SOC/SIEM implementation details
- provider-side org governance outside the app's control

## Assumptions

- `ticket-to-pr` is deployed as a shared service, not just a single-user local tool.
- The deployment may serve multiple tenants.
- Tenants may map to GitHub orgs, Slack workspaces, Google Chat spaces, or internal business units.
- The central operator wants the admin UI available to a limited set of trusted users.
- The public internet may reach at least some webhook endpoints.
- The current phase remains Codex-first for agent execution.

## Current-State Findings

These findings are based on the current `codex/phase1-runtime` branch.

### 1. Admin auth is not deployment-grade yet

Current behavior:

- `/api/admin/*` can be protected by a single global `ADMIN_API_KEY` in `packages/ingestion/src/admin/index.ts`.
- `/admin/` static UI is served without any built-in browser auth in the same file.
- The shipped frontend fetches `/api/admin/*` directly and does not attach an API key header.

Implication:

- In practice, central deployments are pushed toward "no auth" or "put a reverse proxy in front and hope everyone uses it correctly."
- There is no app-native session, no login flow, and no user identity inside the admin surface.

### 2. Tenant authorization is not enforced as a first-class control

Current behavior:

- Many admin routes accept `tenantId` from query/body.
- There is no authenticated user identity and no role-to-tenant policy enforcement.
- Webhook tenant resolution currently allows `requestTenantId` to influence tenant selection before source mapping.

Implication:

- This is not safe for a real multi-tenant central control plane.
- Even if callers are authenticated, there is no trustworthy server-side authorization model to constrain which tenant they may view or mutate.

### 3. Google Chat webhook verification is weaker than recommended

Current behavior:

- Google Chat requests are accepted using a stored bearer-style webhook token.
- The service does not verify the Google-signed bearer token/OIDC or JWT described in Google's current guidance.

Implication:

- This is weaker than the provider-recommended trust model.
- For an internet-facing central deployment, Google Chat ingress should be upgraded before calling the perimeter strong.

### 4. Slack and GitHub webhook verification are materially better

Current behavior:

- Slack validates `X-Slack-Signature` and timestamp against the raw body.
- GitHub validates `X-Hub-Signature-256` against the raw body.
- Zendesk supports HMAC verification, but still permits weaker query-token auth.

Implication:

- Slack and GitHub are on the right path.
- Zendesk should be pushed to HMAC-only for production deployments.

### 5. Secret handling in runtime paths still has leakage risk

Current behavior:

- GitHub tokens appear in command lines and helper scripts in some E2B/SSH/backend flows.
- Repo profiling can inject tokens directly into clone URLs.

Implication:

- Tokens can leak through process listings, shell traces, debug logs, crash dumps, command history, or persisted helper scripts.

### 6. Public perimeter controls are thin

Current behavior:

- Ingestion binds to `0.0.0.0`.
- No built-in rate limiting.
- No built-in security headers.
- No explicit CSRF protection for an authenticated browser-admin model.

Implication:

- The current stack is fine for local development and internal testing, but not yet shaped like a hardened production internet-facing service.

## Threat Model

### Assets to protect

- tenant-scoped credentials for GitHub, Slack, Google Chat, Zendesk, Codex, and environments
- repository contents and generated PRs
- agent prompts, outputs, thread history, and user messages
- admin controls for environments, runtime profiles, repos, and integrations
- execution environments and their network reachability

### Trust boundaries

1. Browser admin users -> admin UI/admin API
2. External SaaS platforms -> webhook ingress
3. Ingestion service -> database/Redis
4. Ingestion service -> orchestrator/queues
5. Orchestrator -> execution environment
6. Agent runtime -> internet/GitHub/provider APIs

### Primary attacker classes

- unauthenticated internet attacker probing public endpoints
- authenticated but unauthorized internal user attempting tenant crossover
- compromised tenant trying to pivot into another tenant
- prompt-injection or malicious content delivered through source messages or repo content
- operator error or misconfiguration causing accidental exposure
- compromised runtime environment trying to exfiltrate secrets or reach internal services

## Security Objectives

The target deployment should satisfy these properties:

1. All admin access is authenticated with enterprise identity.
2. Every admin action is authorized against tenant membership and role.
3. Webhook ingress only accepts requests provably sent by the provider.
4. External callers cannot choose the tenant by query param or body field.
5. Secrets are encrypted at rest and not exposed in CLI args, logs, URLs, or long-lived temp files.
6. Each run executes in an isolated environment with restricted blast radius.
7. High-risk actions are auditable by actor, tenant, action, resource, and outcome.
8. Abuse is rate-limited, bounded by budget, and visible to operators.

## Recommended Security Architecture

### 1. Split the system into three planes

#### Public ingress plane

Expose only:

- `/webhooks/slack`
- `/webhooks/gchat`
- `/webhooks/github/app`
- `/webhooks/zendesk`
- `/health` or a private equivalent

Do not expose `/admin` or `/api/admin/*` on the same public host.

Recommended deployment shape:

- `admin.ticket-to-pr.example.com` -> private / identity-gated
- `ingest.ticket-to-pr.example.com` -> public webhooks only

This is the cleanest way to reduce accidental admin exposure.

#### Private control plane

Expose:

- `/admin/*`
- `/api/admin/*`

Guard it with:

- enterprise OIDC SSO at the edge
- app-side session validation
- app-side RBAC and tenant scoping

#### Execution plane

Keep the orchestrator and runtime workers off the public internet.

Preferred order for central deployment:

1. E2B or an equivalent ephemeral sandbox backend
2. locked-down container workers
3. SSH only for highly trusted internal repos or special cases
4. local backend disabled in central production

### 2. Admin authentication model

#### Required model

Use OIDC for authentication and SSO.

Recommended identity sources:

- Google Workspace
- Okta
- Azure AD / Entra ID
- another OIDC-compliant provider

Recommended session model:

- edge proxy validates user login and forwards signed identity headers, or
- the Fastify app performs the OIDC code flow directly

Either way, the app must establish a server-side identity object containing:

- `user_id`
- `email`
- `display_name`
- `groups` or role claims
- session issue/expiry data

#### Why not a single admin API key?

Because a single global key gives you:

- no user identity
- no tenant scoping
- no per-user audit trail
- unsafe browser ergonomics
- poor revocation

Keep `ADMIN_API_KEY` only as a temporary bootstrap fallback for localhost/dev.

#### Browser hardening

For the browser-admin surface:

- use secure, httpOnly, sameSite cookies for the app session
- use CSRF protection for state-changing admin endpoints
- add security headers with `@fastify/helmet`
- require HTTPS only

### 3. Authorization and tenant isolation model

#### Core rule

Tenant identity must come from the authenticated session and server-side policy, not from query parameters or request bodies.

Replace the current "caller passes `tenantId`" model with:

- authenticated user -> tenant memberships -> allowed actions

#### Proposed schema additions

Add:

- `users`
- `roles`
- `user_tenant_roles`
- optional `service_accounts` for machine access
- `audit_events`

Role examples:

- `platform_admin`
- `tenant_admin`
- `tenant_operator`
- `tenant_viewer`

#### Enforcement rule

Every admin route must derive the effective tenant set from the user session.

Examples:

- `tenant_admin` can only configure integrations for assigned tenants
- `tenant_viewer` can read jobs/logs but not mutate runtime profiles
- `platform_admin` can see cross-tenant inventory and break-glass controls

#### Remove dangerous patterns

- remove `tenantId` from externally caller-controlled admin inputs wherever possible
- never trust `requestTenantId` on webhook routes
- resolve webhooks by provider-verifiable identifiers plus server-side source mapping

### 4. Webhook security model

#### Slack

Keep:

- HMAC verification on raw body
- timestamp replay window
- constant-time compare

Add:

- per-endpoint rate limiting
- provider-aware abuse detection
- optional allowlist of Slack source IP ranges only as defense-in-depth, not as primary auth

#### GitHub

Keep:

- `X-Hub-Signature-256` verification

Improve:

- setup-session/state validation
- reject missing/expired/unknown state in manifest flows
- consume setup sessions once used
- avoid fallback to `"default"` tenant in callback flows

#### Google Chat

Change the trust model.

Production deployment should verify Google's signed bearer token as documented by Google Chat:

- verify OIDC ID token or JWT
- verify audience
- verify issuer/email is `chat@system.gserviceaccount.com`
- return `401` on failed verification

The current shared token flow can remain as a local/dev compatibility path, but should be disabled by default in production.

#### Zendesk

Production default should be:

- HMAC signing secret verification only

Keep URL token auth only as a temporary bootstrap/dev fallback.

### 5. OAuth and setup-flow hardening

All provider onboarding flows must use durable state tracking with:

- single-use state tokens
- explicit expiration enforcement
- tenant binding
- replay prevention
- callback validation before credentials are written

For browser redirects:

- do not fall back silently to `"default"`
- show explicit setup failure if state is missing or invalid

### 6. Secret management

#### Current acceptable baseline

- AES-GCM encrypted credentials at rest with `ENCRYPTION_KEY`

#### Required production target

Move toward:

- cloud KMS or Vault-backed envelope encryption
- rotation support
- separate encryption key management from app deployment

Recommended production shape:

- database stores ciphertext only
- app instances get decryption capability through workload identity or tightly scoped secret manager access

#### Secret exposure rules

Do not:

- place tokens in command-line args
- inject tokens into clone URLs
- log tokens
- persist long-lived helper scripts containing raw tokens
- store provider webhook tokens in URLs when stronger provider verification exists

Prefer:

- short-lived temp files with strict permissions
- process environment only when necessary and tightly scoped
- provider-native app installations and short-lived tokens
- secret redaction in logs and event journals

### 7. Runtime isolation

#### Central deployment recommendation

Default to ephemeral sandbox backends for production shared use.

Baseline runtime controls:

- one isolated environment per run
- no host home directory mounts
- ephemeral workspace and Codex home
- strict repo allowlist per tenant
- network egress controls
- no direct access to cloud metadata endpoints
- bounded CPU, memory, time, and disk

#### Egress policy

Allowlist only what the run needs:

- GitHub API and git endpoints
- approved MCP targets
- approved package registries if necessary
- specific integration endpoints

Block:

- RFC1918/private internal ranges unless explicitly needed
- cloud metadata services
- arbitrary outbound fetches from untrusted tool calls

This matters both for classic SSRF and for MCP/prompt-injection-driven exfiltration.

#### Backend posture

- `local` backend: disable in central prod
- `ssh`: require explicit allowlist, dedicated service account, known-host pinning, and strong operator approval
- `e2b`: preferred phase-1 shared runtime if network and logging controls are sufficient

### 8. Observability and audit logging

Security observability should record:

- authenticated user
- tenant
- action
- resource
- request id
- source IP / proxy identity
- outcome
- reason for failure

Examples:

- integration configured
- runtime profile changed
- repo selection changed
- environment test executed
- webhook rejected because signature failed
- agent run created
- PR opened

Requirements:

- redact secrets in logs and transcripts
- separate operator-audit logs from agent transcript logs
- keep immutable-ish audit trail for admin mutations
- alert on repeated webhook verification failures, repeated auth failures, unusual run volume, and cross-tenant access denials

### 9. Abuse prevention and business-flow protection

Add protections for:

- webhook flood / DoS
- admin API brute force
- repeated expensive agent triggers
- excessive sandbox creation
- runaway PR creation

Controls:

- `@fastify/rate-limit` or equivalent
- payload size limits
- per-tenant concurrency caps
- per-tenant daily run budgets
- per-channel and per-thread dedupe
- PR creation quotas and cooldowns
- anomaly alerts on spikes

### 10. Supply chain and dependency posture

Add to CI:

- dependency vulnerability scanning
- secret scanning
- SAST
- SBOM generation
- pinned action/dependency versions

For runtime bundles, MCPs, and skills:

- treat imported bundles as untrusted content
- record provenance
- store hashes
- review before enabling tenant-wide by default
- avoid arbitrary remote execution from marketplace installs without an approval workflow

## Recommended Hardening Phases

### Phase 0: Deployment blockers

These must be done before calling the central deployment secure enough for broad internal use.

1. Put admin behind OIDC SSO.
2. Implement app-side sessions and RBAC.
3. Remove `tenantId` trust from external callers on admin and webhook paths.
4. Verify Google Chat requests using Google's signed token model.
5. Split public webhook ingress from private admin/control plane.
6. Remove secret exposure in command args and clone URLs.

### Phase 1: Production readiness

1. Add rate limiting and payload caps.
2. Add `@fastify/helmet` and CSRF protection for browser-admin state changes.
3. Enforce HMAC-only Zendesk in production.
4. Tighten GitHub setup-session/state validation.
5. Add audit events for all admin mutations.
6. Add secret redaction in transcript/log pipelines.
7. Add runtime egress restrictions and metadata blocking.

### Phase 2: Defense in depth

1. Move encryption to KMS/Vault-backed envelope encryption.
2. Add approval workflow for marketplace-imported MCPs/skills.
3. Add policy engine for tenant/repo/runtime decisions.
4. Add abuse analytics and automated throttling.
5. Add formal security regression suite and tabletop incident runbooks.

## Verification Strategy

### Automated tests

- authorization matrix tests for every admin route
- webhook verification tests for valid, invalid, replayed, and cross-tenant payloads
- OAuth state replay/expiry tests
- secret redaction tests
- runtime token leakage tests
- egress restriction tests
- SSRF and prompt-injection abuse tests on MCP and tool flows

### Browser/integration tests

- SSO login/logout/session expiry
- tenant switching visibility constraints
- forbidden admin mutation attempts
- integration onboarding under correct tenant binding
- admin audit trail visibility

### Security validation gates

Before launch, require:

- no unauthenticated path to `/admin` or `/api/admin/*`
- no admin action accepted without authenticated user identity
- no cross-tenant read/write via user-controlled `tenantId`
- no production Google Chat request accepted without signed-token verification
- no high-severity secret leakage in logs or process args

## Recommended Central Deployment Model

For the DRI-operated org deployment, the recommended posture is:

- one private admin/control-plane hostname behind enterprise SSO
- one public webhook hostname
- app-side RBAC and tenant membership enforcement
- E2B-first runtime for shared execution
- local backend disabled
- SSH backend restricted to exceptional/internal-only scenarios
- GitHub App with least-privilege scopes and draft-PR default behavior
- encrypted credentials with a path to KMS/Vault
- full audit logging for admin mutations and agent side effects

## References

Official/current references used for this design:

- OWASP API Security Top 10 2023: API1 Broken Object Level Authorization  
  https://owasp.org/API-Security/editions/2023/en/0xa1-broken-object-level-authorization/
- OWASP Authorization Cheat Sheet  
  https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html
- OWASP Authentication Cheat Sheet  
  https://cheatsheetseries.owasp.org/cheatsheets/Authentication_Cheat_Sheet.html
- OWASP Secrets Management Cheat Sheet  
  https://cheatsheetseries.owasp.org/cheatsheets/Secrets_Management_Cheat_Sheet.html
- OWASP Logging Cheat Sheet  
  https://cheatsheetseries.owasp.org/cheatsheets/Logging_Cheat_Sheet.html
- OWASP SSRF Prevention Cheat Sheet  
  https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html
- OWASP MCP Security Cheat Sheet  
  https://cheatsheetseries.owasp.org/cheatsheets/MCP_Security_Cheat_Sheet.html
- OAuth 2.0 Security Best Current Practice (RFC 9700, January 2025)  
  https://datatracker.ietf.org/doc/html/rfc9700
- Slack request verification  
  https://docs.slack.dev/authentication/verifying-requests-from-slack/
- GitHub webhook validation  
  https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries
- Google Chat request verification  
  https://developers.google.com/workspace/chat/verify-requests-from-chat
- Zendesk webhook verification  
  https://developer.zendesk.com/documentation/webhooks/verifying/
- Fastify Helmet  
  https://github.com/fastify/fastify-helmet
- Fastify Rate Limit  
  https://github.com/fastify/fastify-rate-limit
- Fastify CSRF Protection  
  https://github.com/fastify/csrf-protection
