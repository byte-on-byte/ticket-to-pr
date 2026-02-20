CREATE TABLE "agent_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" varchar(255) NOT NULL,
	"ticket_id" uuid NOT NULL,
	"target_repo" varchar(255),
	"status" varchar(50) DEFAULT 'pending' NOT NULL,
	"stages_completed" text[] DEFAULT '{}' NOT NULL,
	"failed_stage" varchar(100),
	"error_message" text,
	"diff" text,
	"files_changed" text[] DEFAULT '{}' NOT NULL,
	"branch_name" varchar(255),
	"pr_url" varchar(500),
	"pr_number" integer,
	"token_usage" jsonb,
	"cost_usd" numeric,
	"started_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"duration_seconds" numeric
);
--> statement-breakpoint
CREATE TABLE "repo_profiles" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" varchar(255) NOT NULL,
	"repo_full_name" varchar(500) NOT NULL,
	"default_branch" varchar(255) DEFAULT 'main' NOT NULL,
	"profile" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"last_synced_at" timestamp with time zone,
	"last_profiled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tenants" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" varchar(255) NOT NULL,
	"github_installation_id" bigint,
	"github_org" varchar(255),
	"status" varchar(50) DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tenants_tenant_id_unique" UNIQUE("tenant_id")
);
--> statement-breakpoint
CREATE TABLE "tickets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" varchar(255) NOT NULL,
	"source" varchar(50) NOT NULL,
	"external_id" varchar(255) NOT NULL,
	"title" text NOT NULL,
	"description" text NOT NULL,
	"tags" text[] DEFAULT '{}' NOT NULL,
	"thread_id" varchar(500),
	"reply_metadata" jsonb,
	"classification" varchar(50),
	"classification_confidence" numeric,
	"status" varchar(50) DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_ticket_id_tickets_id_fk" FOREIGN KEY ("ticket_id") REFERENCES "public"."tickets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "repo_profiles" ADD CONSTRAINT "repo_profiles_tenant_id_tenants_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("tenant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_runs_ticket_idx" ON "agent_runs" USING btree ("ticket_id");--> statement-breakpoint
CREATE INDEX "agent_runs_status_idx" ON "agent_runs" USING btree ("status");--> statement-breakpoint
CREATE UNIQUE INDEX "repo_profiles_tenant_repo_idx" ON "repo_profiles" USING btree ("tenant_id","repo_full_name");--> statement-breakpoint
CREATE INDEX "repo_profiles_tenant_active_idx" ON "repo_profiles" USING btree ("tenant_id","is_active");--> statement-breakpoint
CREATE UNIQUE INDEX "tickets_tenant_source_external_idx" ON "tickets" USING btree ("tenant_id","source","external_id");--> statement-breakpoint
CREATE INDEX "tickets_status_idx" ON "tickets" USING btree ("status");--> statement-breakpoint
CREATE INDEX "tickets_tenant_idx" ON "tickets" USING btree ("tenant_id");--> statement-breakpoint
CREATE INDEX "tickets_thread_idx" ON "tickets" USING btree ("tenant_id","source","thread_id");