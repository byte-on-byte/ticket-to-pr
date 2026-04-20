ALTER TABLE "agent_sessions" ADD COLUMN "codex_thread_id" varchar(255);--> statement-breakpoint
ALTER TABLE "agent_sessions" ADD COLUMN "last_event_sequence" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "runtime_spec_id" uuid;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "session_id" uuid;--> statement-breakpoint
CREATE TABLE "tenant_runtime_profiles" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" varchar(255) NOT NULL,
	"profile_key" varchar(100) NOT NULL,
	"runtime_family" varchar(50) DEFAULT 'codex' NOT NULL,
	"environment_backend" varchar(50) NOT NULL,
	"skill_bundles" text[] DEFAULT '{}' NOT NULL,
	"plugin_bundles" text[] DEFAULT '{}' NOT NULL,
	"observability_policy" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE TABLE "runtime_specs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" varchar(255) NOT NULL,
	"runtime_profile_id" uuid,
	"runtime_family" varchar(50) DEFAULT 'codex' NOT NULL,
	"environment_backend" varchar(50) NOT NULL,
	"skill_bundles" text[] DEFAULT '{}' NOT NULL,
	"plugin_bundles" text[] DEFAULT '{}' NOT NULL,
	"observability_policy" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE TABLE "workflow_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" varchar(255) NOT NULL,
	"run_id" uuid NOT NULL,
	"session_id" uuid NOT NULL,
	"runtime_spec_id" uuid,
	"sequence" integer NOT NULL,
	"source" varchar(50) DEFAULT 'codex' NOT NULL,
	"event_type" varchar(100) NOT NULL,
	"event_family" varchar(50),
	"artifact_key" varchar(255),
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE TABLE "workflow_artifacts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" varchar(255) NOT NULL,
	"run_id" uuid NOT NULL,
	"session_id" uuid NOT NULL,
	"runtime_spec_id" uuid,
	"artifact_key" varchar(255) NOT NULL,
	"artifact_type" varchar(100) NOT NULL,
	"storage_backend" varchar(50) DEFAULT 'database' NOT NULL,
	"content_type" varchar(100),
	"size_bytes" bigint,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
ALTER TABLE "tenant_runtime_profiles" ADD CONSTRAINT "tenant_runtime_profiles_tenant_id_tenants_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("tenant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runtime_specs" ADD CONSTRAINT "runtime_specs_tenant_id_tenants_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("tenant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runtime_specs" ADD CONSTRAINT "runtime_specs_runtime_profile_id_tenant_runtime_profiles_id_fk" FOREIGN KEY ("runtime_profile_id") REFERENCES "public"."tenant_runtime_profiles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_runtime_spec_id_runtime_specs_id_fk" FOREIGN KEY ("runtime_spec_id") REFERENCES "public"."runtime_specs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_session_id_agent_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."agent_sessions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_events" ADD CONSTRAINT "workflow_events_tenant_id_tenants_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("tenant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_events" ADD CONSTRAINT "workflow_events_run_id_agent_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."agent_runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_events" ADD CONSTRAINT "workflow_events_session_id_agent_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."agent_sessions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_events" ADD CONSTRAINT "workflow_events_runtime_spec_id_runtime_specs_id_fk" FOREIGN KEY ("runtime_spec_id") REFERENCES "public"."runtime_specs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_artifacts" ADD CONSTRAINT "workflow_artifacts_tenant_id_tenants_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("tenant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_artifacts" ADD CONSTRAINT "workflow_artifacts_run_id_agent_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."agent_runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_artifacts" ADD CONSTRAINT "workflow_artifacts_session_id_agent_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."agent_sessions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_artifacts" ADD CONSTRAINT "workflow_artifacts_runtime_spec_id_runtime_specs_id_fk" FOREIGN KEY ("runtime_spec_id") REFERENCES "public"."runtime_specs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "tenant_runtime_profiles_tenant_key_idx" ON "tenant_runtime_profiles" USING btree ("tenant_id","profile_key");--> statement-breakpoint
CREATE INDEX "tenant_runtime_profiles_tenant_idx" ON "tenant_runtime_profiles" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "runtime_specs_tenant_idx" ON "runtime_specs" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "workflow_events_tenant_idx" ON "workflow_events" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "workflow_events_run_sequence_idx" ON "workflow_events" USING btree ("run_id","sequence");--> statement-breakpoint
CREATE INDEX "workflow_artifacts_tenant_idx" ON "workflow_artifacts" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "workflow_artifacts_run_idx" ON "workflow_artifacts" USING btree ("run_id");
