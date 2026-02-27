import { readFile, writeFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { onboardingProgress } from "../db/schema.js";

const STATE_FILE = join(process.cwd(), ".ttpr-setup.json");

export interface OnboardingMetadata {
  postgresUri?: string;
  redisUri?: string;
  encryptionKey?: string;
  baseUrl?: string;
  tenantId?: string;
  githubAppId?: string;
  githubAppSlug?: string;
  githubOrg?: string;
  orchestratorPid?: number;
  openaiApiKey?: string;
  codingAgent?: string;
  webhookSources?: string[];
}

export interface OnboardingState {
  currentStep: number;       // 1-8
  completedSteps: number[];
  metadata: OnboardingMetadata;
}

const EMPTY_STATE: OnboardingState = {
  currentStep: 1,
  completedSteps: [],
  metadata: {},
};

export class OnboardingStateManager {
  private db: NodePgDatabase<any> | null = null;
  private tenantId: string | null = null;

  /** Attach a DB connection once it's available (after step 2). */
  setDb(db: NodePgDatabase<any>, tenantId?: string): void {
    this.db = db;
    if (tenantId) this.tenantId = tenantId;
  }

  setTenantId(tenantId: string): void {
    this.tenantId = tenantId;
  }

  /** Load state: try file first (for steps 1-2), then DB. */
  async load(): Promise<OnboardingState | null> {
    // Try DB first if available
    if (this.db) {
      const dbState = await this.loadFromDb();
      if (dbState) return dbState;
    }

    // Fall back to file
    return this.loadFromFile();
  }

  /** Save state to current backend (file pre-DB, DB after). */
  async save(state: OnboardingState): Promise<void> {
    if (this.db) {
      await this.saveToDb(state);
    }
    // Always write the file as a backup / for pre-DB steps
    await this.saveToFile(state);
  }

  /** Migrate file-based state to DB after step 2. */
  async migrateToDb(db: NodePgDatabase<any>): Promise<void> {
    this.db = db;
    const fileState = await this.loadFromFile();
    if (fileState) {
      await this.saveToDb(fileState);
    }
  }

  /** Clear all onboarding state. */
  async clear(): Promise<void> {
    // Remove file
    try {
      await unlink(STATE_FILE);
    } catch {
      // File may not exist
    }

    // Remove DB row
    if (this.db && this.tenantId) {
      await this.db
        .delete(onboardingProgress)
        .where(eq(onboardingProgress.tenantId, this.tenantId));
    }
  }

  // --- File backend ---

  private async loadFromFile(): Promise<OnboardingState | null> {
    try {
      const raw = await readFile(STATE_FILE, "utf-8");
      return JSON.parse(raw) as OnboardingState;
    } catch {
      return null;
    }
  }

  private async saveToFile(state: OnboardingState): Promise<void> {
    await writeFile(STATE_FILE, JSON.stringify(state, null, 2));
  }

  // --- DB backend ---

  private async loadFromDb(): Promise<OnboardingState | null> {
    if (!this.db) return null;

    try {
      const tenantFilter = this.tenantId ?? "setup";
      const [row] = await this.db
        .select()
        .from(onboardingProgress)
        .where(eq(onboardingProgress.tenantId, tenantFilter))
        .limit(1);

      if (!row) return null;

      return {
        currentStep: row.currentStep,
        completedSteps: (row.completedSteps ?? []) as number[],
        metadata: (row.metadata ?? {}) as OnboardingMetadata,
      };
    } catch {
      // Table might not exist yet
      return null;
    }
  }

  private async saveToDb(state: OnboardingState): Promise<void> {
    if (!this.db) return;

    const tenantFilter = this.tenantId ?? "setup";

    try {
      const [existing] = await this.db
        .select({ id: onboardingProgress.id })
        .from(onboardingProgress)
        .where(eq(onboardingProgress.tenantId, tenantFilter))
        .limit(1);

      if (existing) {
        await this.db
          .update(onboardingProgress)
          .set({
            currentStep: state.currentStep,
            completedSteps: state.completedSteps,
            metadata: state.metadata,
            updatedAt: new Date(),
          })
          .where(eq(onboardingProgress.id, existing.id));
      } else {
        await this.db.insert(onboardingProgress).values({
          tenantId: tenantFilter,
          currentStep: state.currentStep,
          completedSteps: state.completedSteps,
          metadata: state.metadata,
        });
      }
    } catch {
      // DB may not be ready yet — silently fall back to file
    }
  }
}

export function createEmptyState(): OnboardingState {
  return structuredClone(EMPTY_STATE);
}
