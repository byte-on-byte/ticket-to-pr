import { select } from "@inquirer/prompts";
import { eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { IntegrationRegistry } from "../../integrations/registry.js";
import type { CredentialResolver } from "../../services/credential-resolver.js";
import type { IntegrationId } from "../../integrations/types.js";
import type { CodexProvider } from "../../integrations/codex/provider.js";
import type { ClaudeCodeProvider } from "../../integrations/claude-code/provider.js";
import type { OpenCodeProvider } from "../../integrations/opencode/provider.js";
import { runCodexFlow } from "../flows/codex.js";
import { runClaudeCodeFlow } from "../flows/claude-code.js";
import { runOpenCodeFlow } from "../flows/opencode.js";
import { heading, success, error, info } from "../ui.js";
import { tenants } from "../../db/schema.js";
import type { OnboardingState } from "../onboarding-state.js";
import { resolveOperationalTenantId } from "../../services/tenant-context.js";

export async function runCodingAgentStep(
  state: OnboardingState,
  db: NodePgDatabase<any>,
  registry: IntegrationRegistry,
  credentialResolver: CredentialResolver,
): Promise<void> {
  heading("Step 6 · Coding Agent");

  const tenantId = await resolveOperationalTenantId(db, {
    explicitTenantId: state.metadata.tenantId,
  });

  const agentChoice = await select<"codex" | "claude_code" | "opencode">({
    message: "Which coding agent?",
    choices: [
      { name: "Codex (OpenAI) — recommended", value: "codex" },
      { name: "Claude Code (Anthropic)", value: "claude_code" },
      { name: "OpenCode", value: "opencode" },
    ],
  });

  let result = { configured: false };

  switch (agentChoice) {
    case "codex": {
      const provider = registry.get("codex") as CodexProvider | undefined;
      if (provider) {
        result = await runCodexFlow(provider, credentialResolver, tenantId);
      } else {
        error("Codex provider not found");
      }
      break;
    }
    case "claude_code": {
      const provider = registry.get("claude_code") as ClaudeCodeProvider | undefined;
      if (provider) {
        result = await runClaudeCodeFlow(provider, credentialResolver, tenantId);
      } else {
        error("Claude Code provider not found");
      }
      break;
    }
    case "opencode": {
      const provider = registry.get("opencode") as OpenCodeProvider | undefined;
      if (provider) {
        result = await runOpenCodeFlow(provider, credentialResolver, tenantId);
      } else {
        error("OpenCode provider not found");
      }
      break;
    }
  }

  if (result.configured) {
    // Set as active coding agent
    await db
      .update(tenants)
      .set({ activeCodingAgent: agentChoice, updatedAt: new Date() })
      .where(eq(tenants.tenantId, tenantId));

    state.metadata.codingAgent = agentChoice;
    const agentName = registry.get(agentChoice as IntegrationId)?.manifest.name ?? agentChoice;
    success(`${agentName} set as active coding agent`);
  } else {
    info("Coding agent not configured. You can set it up later.");
  }
}
