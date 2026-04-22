import {
  pgTable,
  uuid,
  varchar,
  text,
  jsonb,
  timestamp,
  integer,
  numeric,
  boolean,
  bigint,
  uniqueIndex,
  index,
} from "drizzle-orm/pg-core";

export const tickets = pgTable(
  "tickets",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: varchar("tenant_id", { length: 255 }).notNull(),
    source: varchar("source", { length: 50 }).notNull(),
    externalId: varchar("external_id", { length: 255 }).notNull(),
    title: text("title").notNull(),
    description: text("description").notNull(),
    tags: text("tags")
      .array()
      .notNull()
      .default([]),
    thread: jsonb("thread").notNull().default([]),
    threadId: varchar("thread_id", { length: 500 }),
    replyMetadata: jsonb("reply_metadata"),
    classification: varchar("classification", { length: 50 }),
    classificationConfidence: numeric("classification_confidence"),
    status: varchar("status", { length: 50 }).notNull().default("pending"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("tickets_tenant_source_external_idx").on(
      table.tenantId,
      table.source,
      table.externalId,
    ),
    index("tickets_status_idx").on(table.status),
    index("tickets_tenant_idx").on(table.tenantId),
    index("tickets_thread_idx").on(table.tenantId, table.source, table.threadId),
  ],
);

export const tenants = pgTable("tenants", {
  id: uuid("id").primaryKey().defaultRandom(),
  tenantId: varchar("tenant_id", { length: 255 }).notNull().unique(),
  githubInstallationId: bigint("github_installation_id", { mode: "number" }),
  githubOrg: varchar("github_org", { length: 255 }),
  activeCodingAgent: varchar("active_coding_agent", { length: 50 }),
  status: varchar("status", { length: 50 }).notNull().default("active"),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const users = pgTable(
  "users",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    email: varchar("email", { length: 320 }).notNull().unique(),
    displayName: varchar("display_name", { length: 255 }),
    isPlatformAdmin: boolean("is_platform_admin").notNull().default(false),
    status: varchar("status", { length: 50 }).notNull().default("active"),
    lastAuthenticatedAt: timestamp("last_authenticated_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("users_status_idx").on(table.status),
  ],
);

export const userTenantRoles = pgTable(
  "user_tenant_roles",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    tenantId: varchar("tenant_id", { length: 255 })
      .notNull()
      .references(() => tenants.tenantId),
    role: varchar("role", { length: 50 }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("user_tenant_roles_user_tenant_idx").on(table.userId, table.tenantId),
    index("user_tenant_roles_tenant_idx").on(table.tenantId),
    index("user_tenant_roles_role_idx").on(table.role),
  ],
);

export const auditEvents = pgTable(
  "audit_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    actorUserId: uuid("actor_user_id").references(() => users.id),
    actorEmail: varchar("actor_email", { length: 320 }),
    tenantId: varchar("tenant_id", { length: 255 })
      .references(() => tenants.tenantId),
    action: varchar("action", { length: 100 }).notNull(),
    resourceType: varchar("resource_type", { length: 100 }).notNull(),
    resourceId: varchar("resource_id", { length: 255 }),
    outcome: varchar("outcome", { length: 50 }).notNull(),
    metadata: jsonb("metadata").notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("audit_events_actor_idx").on(table.actorUserId),
    index("audit_events_tenant_idx").on(table.tenantId),
    index("audit_events_action_idx").on(table.action),
    index("audit_events_created_idx").on(table.createdAt),
  ],
);

export const repoProfiles = pgTable(
  "repo_profiles",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: varchar("tenant_id", { length: 255 })
      .notNull()
      .references(() => tenants.tenantId),
    repoFullName: varchar("repo_full_name", { length: 500 }).notNull(),
    defaultBranch: varchar("default_branch", { length: 255 })
      .notNull()
      .default("main"),
    profile: jsonb("profile").notNull().default({}),
    description: text("description").notNull().default(""),
    isActive: boolean("is_active").notNull().default(true),
    isSelected: boolean("is_selected").notNull().default(true),
    lastSyncedAt: timestamp("last_synced_at", { withTimezone: true }),
    lastProfiledAt: timestamp("last_profiled_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("repo_profiles_tenant_repo_idx").on(
      table.tenantId,
      table.repoFullName,
    ),
    index("repo_profiles_tenant_active_idx").on(table.tenantId, table.isActive),
    index("repo_profiles_tenant_selected_idx").on(table.tenantId, table.isSelected),
  ],
);

export const sourceConnections = pgTable(
  "source_connections",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    sourceType: varchar("source_type", { length: 50 }).notNull(),
    sourceIdentifier: varchar("source_identifier", { length: 255 }).notNull(),
    tenantId: varchar("tenant_id", { length: 255 })
      .notNull()
      .references(() => tenants.tenantId),
    metadata: jsonb("metadata").default({}),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("source_connections_type_identifier_idx").on(
      table.sourceType,
      table.sourceIdentifier,
    ),
    index("source_connections_tenant_idx").on(table.tenantId),
  ],
);

export const integrationConfigs = pgTable(
  "integration_configs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    integrationId: varchar("integration_id", { length: 50 }).notNull(),
    tenantId: varchar("tenant_id", { length: 255 }).notNull(),
    encryptedCredentials: text("encrypted_credentials").notNull(),
    configuredAt: timestamp("configured_at", { withTimezone: true }),
    lastHealthCheck: jsonb("last_health_check"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("integration_configs_integration_tenant_idx").on(
      table.integrationId,
      table.tenantId,
    ),
    index("integration_configs_tenant_idx").on(table.tenantId),
  ],
);

export const setupSessions = pgTable(
  "setup_sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    integrationId: varchar("integration_id", { length: 50 }).notNull(),
    tenantId: varchar("tenant_id", { length: 255 }).notNull(),
    state: varchar("state", { length: 255 }).notNull().unique(),
    redirectUri: text("redirect_uri"),
    metadata: jsonb("metadata").default({}),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("setup_sessions_state_idx").on(table.state),
    index("setup_sessions_integration_tenant_idx").on(
      table.integrationId,
      table.tenantId,
    ),
  ],
);

export const environmentConfigs = pgTable(
  "environment_configs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: varchar("tenant_id", { length: 255 })
      .notNull()
      .references(() => tenants.tenantId),
    backend: varchar("backend", { length: 50 }).notNull(),
    name: varchar("name", { length: 255 }).notNull(),
    config: jsonb("config").notNull().default({}),
    encryptedSecrets: text("encrypted_secrets"),
    capabilities: text("capabilities")
      .array()
      .notNull()
      .default([]),
    isDefault: boolean("is_default").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("environment_configs_tenant_idx").on(table.tenantId),
  ],
);

export const agentSessions = pgTable(
  "agent_sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ticketId: varchar("ticket_id", { length: 255 }).notNull(),
    tenantId: varchar("tenant_id", { length: 255 })
      .notNull()
      .references(() => tenants.tenantId),
    environmentConfigId: uuid("environment_config_id").references(
      () => environmentConfigs.id,
    ),
    environmentId: varchar("environment_id", { length: 255 }),
    status: varchar("status", { length: 50 }).notNull().default("provisioning"),
    agentBackend: varchar("agent_backend", { length: 50 }),
    prompt: text("prompt"),
    pendingQuestion: text("pending_question"),
    resumeCount: integer("resume_count").notNull().default(0),
    startedAt: timestamp("started_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    heartbeatAt: timestamp("heartbeat_at", { withTimezone: true }),
    timeoutSeconds: integer("timeout_seconds").notNull().default(1800),
    progressKey: varchar("progress_key", { length: 255 }),
    result: jsonb("result"),
    error: text("error"),
    // Observability columns
    tokenUsage: jsonb("token_usage"),
    turnsCompleted: integer("turns_completed"),
    costUsd: numeric("cost_usd"),
    llmModel: varchar("llm_model", { length: 100 }),
    claudeSessionId: varchar("claude_session_id", { length: 255 }),
    codexThreadId: varchar("codex_thread_id", { length: 255 }),
    mcpServersLoaded: text("mcp_servers_loaded").array(),
    lastEventSequence: integer("last_event_sequence").notNull().default(0),
    retryCount: integer("retry_count").notNull().default(0),
    retryErrors: jsonb("retry_errors"),
    // Phase 4: investigation support
    investigationResult: jsonb("investigation_result"),
    investigationDurationSeconds: numeric("investigation_duration_seconds"),
    agentPhase: varchar("agent_phase", { length: 50 }),
    pipelineSummary: jsonb("pipeline_summary"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("agent_sessions_ticket_idx").on(table.ticketId),
    index("agent_sessions_tenant_idx").on(table.tenantId),
    index("agent_sessions_status_idx").on(table.status),
  ],
);

export const onboardingProgress = pgTable("onboarding_progress", {
  id: uuid("id").primaryKey().defaultRandom(),
  tenantId: varchar("tenant_id", { length: 255 }).unique(),
  currentStep: integer("current_step").notNull().default(1),
  completedSteps: jsonb("completed_steps").notNull().default([]),
  metadata: jsonb("metadata").notNull().default({}),
  startedAt: timestamp("started_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const tenantEnvironmentProfiles = pgTable(
  "tenant_environment_profiles",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: varchar("tenant_id", { length: 255 })
      .notNull()
      .references(() => tenants.tenantId),
    profileKey: varchar("profile_key", { length: 100 }).notNull(),
    content: jsonb("content").notNull().default({}),
    description: text("description"),
    isActive: boolean("is_active").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("tenant_env_profiles_tenant_key_idx").on(
      table.tenantId,
      table.profileKey,
    ),
    index("tenant_env_profiles_tenant_idx").on(table.tenantId),
  ],
);

export const tenantRuntimeProfiles = pgTable(
  "tenant_runtime_profiles",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: varchar("tenant_id", { length: 255 })
      .notNull()
      .references(() => tenants.tenantId),
    profileKey: varchar("profile_key", { length: 100 }).notNull(),
    description: text("description"),
    isDefault: boolean("is_default").notNull().default(false),
    content: jsonb("content").notNull().default({}),
    isActive: boolean("is_active").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("tenant_runtime_profiles_tenant_key_idx").on(
      table.tenantId,
      table.profileKey,
    ),
    index("tenant_runtime_profiles_tenant_idx").on(table.tenantId),
  ],
);

export const tenantRuntimeBundles = pgTable(
  "tenant_runtime_bundles",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: varchar("tenant_id", { length: 255 }).references(
      () => tenants.tenantId,
    ),
    runtimeFamily: varchar("runtime_family", { length: 50 }).notNull().default("codex"),
    bundleKind: varchar("bundle_kind", { length: 20 }).notNull(),
    slug: varchar("slug", { length: 255 }).notNull(),
    displayName: varchar("display_name", { length: 255 }).notNull(),
    description: text("description"),
    sourceType: varchar("source_type", { length: 50 }).notNull(),
    sourceRef: text("source_ref"),
    installPath: text("install_path").notNull(),
    homepageUrl: text("homepage_url"),
    metadata: jsonb("metadata").notNull().default({}),
    isShared: boolean("is_shared").notNull().default(false),
    isActive: boolean("is_active").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("tenant_runtime_bundles_runtime_kind_slug_idx").on(
      table.runtimeFamily,
      table.bundleKind,
      table.slug,
    ),
    index("tenant_runtime_bundles_tenant_idx").on(table.tenantId, table.isActive),
    index("tenant_runtime_bundles_shared_idx").on(table.runtimeFamily, table.bundleKind, table.isShared),
  ],
);

export const runtimeSpecs = pgTable(
  "runtime_specs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: varchar("tenant_id", { length: 255 })
      .notNull()
      .references(() => tenants.tenantId),
    runtimeProfileId: uuid("runtime_profile_id").references(
      () => tenantRuntimeProfiles.id,
    ),
    content: jsonb("content").notNull(),
    contentSha256: varchar("content_sha256", { length: 64 }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("runtime_specs_tenant_idx").on(table.tenantId),
  ],
);

export const agentMemories = pgTable(
  "agent_memories",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: varchar("tenant_id", { length: 255 })
      .notNull()
      .references(() => tenants.tenantId),
    repoFullName: varchar("repo_full_name", { length: 500 }).notNull(),
    ticketId: varchar("ticket_id", { length: 255 }).notNull(),
    sessionId: varchar("session_id", { length: 255 }),
    classification: varchar("classification", { length: 50 }).notNull(),
    summary: text("summary").notNull(),
    keywords: text("keywords").array().notNull().default([]),
    resolutionType: varchar("resolution_type", { length: 50 }).notNull(),
    filesChanged: text("files_changed").array().notNull().default([]),
    prUrl: varchar("pr_url", { length: 500 }),
    qualityScore: numeric("quality_score"),
    memoryMetadata: jsonb("memory_metadata"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("agent_memories_tenant_repo_idx").on(
      table.tenantId,
      table.repoFullName,
    ),
  ],
);

export const agentRuns = pgTable(
  "agent_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: varchar("tenant_id", { length: 255 }).notNull(),
    ticketId: uuid("ticket_id")
      .notNull()
      .references(() => tickets.id),
    targetRepo: varchar("target_repo", { length: 255 }),
    status: varchar("status", { length: 50 }).notNull().default("pending"),
    stagesCompleted: text("stages_completed")
      .array()
      .notNull()
      .default([]),
    failedStage: varchar("failed_stage", { length: 100 }),
    errorMessage: text("error_message"),
    diff: text("diff"),
    filesChanged: text("files_changed")
      .array()
      .notNull()
      .default([]),
    branchName: varchar("branch_name", { length: 255 }),
    prUrl: varchar("pr_url", { length: 500 }),
    prNumber: integer("pr_number"),
    runtimeSpecId: uuid("runtime_spec_id").references(() => runtimeSpecs.id),
    sessionId: uuid("session_id").references(() => agentSessions.id),
    tokenUsage: jsonb("token_usage"),
    costUsd: numeric("cost_usd"),
    startedAt: timestamp("started_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    durationSeconds: numeric("duration_seconds"),
  },
  (table) => [
    index("agent_runs_ticket_idx").on(table.ticketId),
    index("agent_runs_status_idx").on(table.status),
  ],
);

export const workflowEvents = pgTable(
  "workflow_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: varchar("tenant_id", { length: 255 })
      .notNull()
      .references(() => tenants.tenantId),
    runId: uuid("run_id")
      .notNull()
      .references(() => agentRuns.id),
    sessionId: uuid("session_id")
      .notNull()
      .references(() => agentSessions.id),
    runtimeSpecId: uuid("runtime_spec_id").references(() => runtimeSpecs.id),
    sequence: integer("sequence").notNull(),
    source: varchar("source", { length: 50 }).notNull().default("codex"),
    eventType: varchar("event_type", { length: 100 }).notNull(),
    eventFamily: varchar("event_family", { length: 50 }),
    artifactKey: varchar("artifact_key", { length: 255 }),
    payload: jsonb("payload").notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("workflow_events_tenant_idx").on(table.tenantId),
    uniqueIndex("workflow_events_run_sequence_idx").on(
      table.runId,
      table.sequence,
    ),
  ],
);

export const workflowArtifacts = pgTable(
  "workflow_artifacts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: varchar("tenant_id", { length: 255 })
      .notNull()
      .references(() => tenants.tenantId),
    runId: uuid("run_id")
      .notNull()
      .references(() => agentRuns.id),
    sessionId: uuid("session_id")
      .notNull()
      .references(() => agentSessions.id),
    runtimeSpecId: uuid("runtime_spec_id").references(() => runtimeSpecs.id),
    artifactKey: varchar("artifact_key", { length: 255 }).notNull(),
    artifactType: varchar("artifact_type", { length: 100 }).notNull(),
    storageBackend: varchar("storage_backend", { length: 50 })
      .notNull()
      .default("database"),
    path: varchar("path", { length: 1000 }).notNull(),
    contentType: varchar("content_type", { length: 100 }),
    sizeBytes: bigint("size_bytes", { mode: "number" }),
    metadata: jsonb("metadata").notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("workflow_artifacts_tenant_idx").on(table.tenantId),
    uniqueIndex("workflow_artifacts_run_artifact_key_idx").on(
      table.runId,
      table.artifactKey,
    ),
  ],
);
