CREATE TABLE "tenant_runtime_bundles" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" varchar(255),
	"runtime_family" varchar(50) DEFAULT 'codex' NOT NULL,
	"bundle_kind" varchar(20) NOT NULL,
	"slug" varchar(255) NOT NULL,
	"display_name" varchar(255) NOT NULL,
	"description" text,
	"source_type" varchar(50) NOT NULL,
	"source_ref" text,
	"install_path" text NOT NULL,
	"homepage_url" text,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"is_shared" boolean DEFAULT false NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
ALTER TABLE "tenant_runtime_bundles" ADD CONSTRAINT "tenant_runtime_bundles_tenant_id_tenants_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("tenant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "tenant_runtime_bundles_runtime_kind_slug_idx" ON "tenant_runtime_bundles" USING btree ("runtime_family","bundle_kind","slug");--> statement-breakpoint
CREATE INDEX "tenant_runtime_bundles_tenant_idx" ON "tenant_runtime_bundles" USING btree ("tenant_id","is_active");--> statement-breakpoint
CREATE INDEX "tenant_runtime_bundles_shared_idx" ON "tenant_runtime_bundles" USING btree ("runtime_family","bundle_kind","is_shared");
