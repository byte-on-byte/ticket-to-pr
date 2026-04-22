ALTER TABLE "repo_profiles"
ADD COLUMN "is_selected" boolean DEFAULT true NOT NULL;

UPDATE "repo_profiles"
SET "is_selected" = "is_active"
WHERE "is_selected" IS DISTINCT FROM "is_active";

CREATE INDEX "repo_profiles_tenant_selected_idx"
ON "repo_profiles" ("tenant_id","is_selected");
