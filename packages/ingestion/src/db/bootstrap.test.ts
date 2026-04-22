import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { describe, expect, it } from "vitest";

import { applySqlMigrations, parseMigrationStatements } from "./bootstrap.js";

class MockSqlClient {
  queries: Array<{ text: string; params?: unknown[] }> = [];
  journal = new Map<string, { checksum: string; applied_via: string }>();
  satisfiedChecks = new Map<string, boolean>();

  async query<T = unknown>(text: string, params?: unknown[]): Promise<{ rows: T[] }> {
    const normalized = text.trim().replace(/\s+/g, " ");
    this.queries.push({ text: normalized, params });

    if (normalized.startsWith("create table if not exists _ttpr_schema_migrations")) {
      return { rows: [] as T[] };
    }

    if (normalized.startsWith("select filename, checksum, applied_via from _ttpr_schema_migrations")) {
      return {
        rows: Array.from(this.journal.entries()).map(([filename, row]) => ({
          filename,
          checksum: row.checksum,
          applied_via: row.applied_via,
        })) as T[],
      };
    }

    if (normalized.startsWith("insert into _ttpr_schema_migrations")) {
      const [filename, checksum, appliedVia] = params as [string, string, string];
      this.journal.set(filename, { checksum, applied_via: appliedVia });
      return { rows: [] as T[] };
    }

    if (normalized.includes("from information_schema.tables")) {
      return { rows: [{ present: this.satisfiedChecks.get(`table:${params?.[0]}`) ?? false }] as T[] };
    }

    if (normalized.includes("from information_schema.columns")) {
      return {
        rows: [
          {
            present: this.satisfiedChecks.get(`column:${params?.[0]}.${params?.[1]}`) ?? false,
          },
        ] as T[],
      };
    }

    if (normalized.startsWith("select to_regclass")) {
      return { rows: [{ present: this.satisfiedChecks.get(`index:${params?.[0]}`) ?? false }] as T[] };
    }

    return { rows: [] as T[] };
  }
}

function makeMigrationsDir(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "ttpr-migrations-"));
  for (const [filename, contents] of Object.entries(files)) {
    writeFileSync(join(dir, filename), contents);
  }
  return dir;
}

describe("db bootstrap", () => {
  it("splits versioned SQL files on statement breakpoints", () => {
    expect(
      parseMigrationStatements(`
        create table one ();
        --> statement-breakpoint

        alter table one add column two int;
      `),
    ).toEqual([
      "create table one ();",
      "alter table one add column two int;",
    ]);
  });

  it("executes pending migrations and records them in the journal", async () => {
    const client = new MockSqlClient();
    const migrationsDir = makeMigrationsDir({
      "0004_ticket_thread_snapshot.sql": `
        alter table tickets add column thread jsonb;
        --> statement-breakpoint
        create index tickets_thread_idx on tickets (thread);
      `,
    });

    const result = await applySqlMigrations(client, { migrationsDir });

    expect(result).toEqual({
      executed: ["0004_ticket_thread_snapshot.sql"],
      backfilled: [],
    });
    expect(client.queries.map((query) => query.text)).toContain("begin");
    expect(client.queries.map((query) => query.text)).toContain("alter table tickets add column thread jsonb;");
    expect(client.queries.map((query) => query.text)).toContain("create index tickets_thread_idx on tickets (thread);");
    expect(client.queries.map((query) => query.text)).toContain("commit");
    expect(client.journal.get("0004_ticket_thread_snapshot.sql")?.applied_via).toBe("executed");
  });

  it("backfills satisfied migrations without replaying SQL", async () => {
    const client = new MockSqlClient();
    client.satisfiedChecks.set("column:tickets.thread", true);
    const migrationsDir = makeMigrationsDir({
      "0004_ticket_thread_snapshot.sql": `
        alter table tickets add column thread jsonb;
      `,
    });

    const result = await applySqlMigrations(client, { migrationsDir });

    expect(result).toEqual({
      executed: [],
      backfilled: ["0004_ticket_thread_snapshot.sql"],
    });
    expect(client.queries.map((query) => query.text)).not.toContain("begin");
    expect(client.queries.map((query) => query.text)).not.toContain("alter table tickets add column thread jsonb;");
    expect(client.journal.get("0004_ticket_thread_snapshot.sql")?.applied_via).toBe("backfilled");
  });
});
