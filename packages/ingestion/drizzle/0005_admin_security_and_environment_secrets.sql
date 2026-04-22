CREATE TABLE "users" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "email" varchar(320) NOT NULL,
  "display_name" varchar(255),
  "is_platform_admin" boolean DEFAULT false NOT NULL,
  "status" varchar(50) DEFAULT 'active' NOT NULL,
  "last_authenticated_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "users_email_unique" UNIQUE("email")
);
--> statement-breakpoint
CREATE TABLE "user_tenant_roles" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE cascade,
  "tenant_id" varchar(255) NOT NULL REFERENCES "tenants"("tenant_id") ON DELETE cascade,
  "role" varchar(50) NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "user_tenant_roles_user_tenant_unique" UNIQUE("user_id","tenant_id")
);
--> statement-breakpoint
CREATE TABLE "audit_events" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "actor_user_id" uuid REFERENCES "users"("id"),
  "actor_email" varchar(320),
  "tenant_id" varchar(255) REFERENCES "tenants"("tenant_id"),
  "action" varchar(100) NOT NULL,
  "resource_type" varchar(100) NOT NULL,
  "resource_id" varchar(255),
  "outcome" varchar(50) NOT NULL,
  "metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "user_tenant_roles_user_idx" ON "user_tenant_roles" ("user_id");
--> statement-breakpoint
CREATE INDEX "user_tenant_roles_tenant_idx" ON "user_tenant_roles" ("tenant_id");
--> statement-breakpoint
CREATE INDEX "audit_events_actor_idx" ON "audit_events" ("actor_user_id");
--> statement-breakpoint
CREATE INDEX "audit_events_tenant_idx" ON "audit_events" ("tenant_id");
--> statement-breakpoint
CREATE INDEX "audit_events_action_idx" ON "audit_events" ("action");
--> statement-breakpoint
CREATE INDEX "audit_events_created_idx" ON "audit_events" ("created_at");
--> statement-breakpoint
ALTER TABLE "environment_configs"
ADD COLUMN "encrypted_secrets" text;
