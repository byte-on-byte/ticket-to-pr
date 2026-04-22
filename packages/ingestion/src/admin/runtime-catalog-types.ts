export type RuntimeCatalogInstallState = "installed" | "available";

export type RuntimeCatalogEntry = {
  slug: string;
  name: string;
  description?: string | null;
  kind: "skill" | "mcp_server";
  source: "managed" | "configured_home" | "openai_curated" | "custom" | "openai_preset" | "mcp_registry";
  installState: RuntimeCatalogInstallState;
  sourceRef?: string | null;
  homepageUrl?: string | null;
  metadata?: Record<string, unknown>;
};
