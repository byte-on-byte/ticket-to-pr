import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import pg from "pg";

import { logger } from "../shared/logger.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = join(__dirname, "../../drizzle");
const MIGRATION_TABLE = "_ttpr_schema_migrations";

type MigrationMode = "executed" | "backfilled";

type SqlClient = {
  query<T = unknown>(text: string, params?: unknown[]): Promise<{ rows: T[] }>;
};

type MigrationRecord = {
  filename: string;
  checksum: string;
  applied_via: MigrationMode;
};

type SchemaCheck = {
  label: string;
  sql: string;
  params: string[];
};

const schemaChecksByFilename: Record<string, readonly SchemaCheck[]> = {
  "0000_nostalgic_the_hunter.sql": [
    tableExistsCheck("agent_runs"),
    tableExistsCheck("repo_profiles"),
    tableExistsCheck("tenants"),
    tableExistsCheck("tickets"),
  ],
  "0001_phase1_runtime_journal.sql": [
    tableExistsCheck("tenant_runtime_profiles"),
    tableExistsCheck("runtime_specs"),
    tableExistsCheck("workflow_events"),
    tableExistsCheck("workflow_artifacts"),
    columnExistsCheck("agent_sessions", "codex_thread_id"),
    columnExistsCheck("agent_sessions", "last_event_sequence"),
    columnExistsCheck("agent_runs", "runtime_spec_id"),
    columnExistsCheck("agent_runs", "session_id"),
  ],
  "0002_repo_selection.sql": [
    columnExistsCheck("repo_profiles", "is_selected"),
    indexExistsCheck("repo_profiles_tenant_selected_idx"),
  ],
  "0003_runtime_bundle_registry.sql": [
    tableExistsCheck("tenant_runtime_bundles"),
  ],
  "0004_ticket_thread_snapshot.sql": [
    columnExistsCheck("tickets", "thread"),
  ],
  "0005_admin_security_and_environment_secrets.sql": [
    tableExistsCheck("users"),
    tableExistsCheck("user_tenant_roles"),
    tableExistsCheck("audit_events"),
    columnExistsCheck("environment_configs", "encrypted_secrets"),
  ],
};

function tableExistsCheck(tableName: string): SchemaCheck {
  return {
    label: `table:${tableName}`,
    sql: `
      select exists (
        select 1
        from information_schema.tables
        where table_schema = 'public' and table_name = $1
      ) as present
    `,
    params: [tableName],
  };
}

function columnExistsCheck(tableName: string, columnName: string): SchemaCheck {
  return {
    label: `column:${tableName}.${columnName}`,
    sql: `
      select exists (
        select 1
        from information_schema.columns
        where table_schema = 'public'
          and table_name = $1
          and column_name = $2
      ) as present
    `,
    params: [tableName, columnName],
  };
}

function indexExistsCheck(indexName: string): SchemaCheck {
  return {
    label: `index:${indexName}`,
    sql: "select to_regclass($1) is not null as present",
    params: [indexName],
  };
}

export function parseMigrationStatements(sql: string): string[] {
  return sql
    .split("--> statement-breakpoint")
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}

async function ensureMigrationJournal(client: SqlClient): Promise<void> {
  await client.query(`
    create table if not exists ${MIGRATION_TABLE} (
      filename varchar(255) primary key,
      checksum varchar(128) not null,
      applied_via varchar(20) not null,
      applied_at timestamp with time zone default now() not null
    )
  `);
}

async function loadAppliedMigrations(client: SqlClient): Promise<Map<string, MigrationRecord>> {
  const result = await client.query<MigrationRecord>(`
    select filename, checksum, applied_via
    from ${MIGRATION_TABLE}
    order by filename asc
  `);
  return new Map(result.rows.map((row) => [row.filename, row]));
}

async function listMigrationFiles(migrationsDir: string): Promise<string[]> {
  const entries = await readdir(migrationsDir, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".sql"))
    .map((entry) => entry.name)
    .sort();
}

async function readMigrationFile(migrationsDir: string, filename: string) {
  const path = join(migrationsDir, filename);
  const contents = await readFile(path, "utf8");
  return {
    filename,
    path,
    checksum: `${contents.length}:${Buffer.from(contents).toString("base64url").slice(0, 32)}`,
    statements: parseMigrationStatements(contents),
  };
}

async function migrationAlreadySatisfied(client: SqlClient, filename: string): Promise<boolean> {
  const checks = schemaChecksByFilename[filename];
  if (!checks || checks.length === 0) {
    return false;
  }

  for (const check of checks) {
    const result = await client.query<{ present: boolean }>(check.sql, check.params);
    if (!result.rows[0]?.present) {
      return false;
    }
  }

  return true;
}

async function recordMigration(
  client: SqlClient,
  filename: string,
  checksum: string,
  appliedVia: MigrationMode,
): Promise<void> {
  await client.query(
    `
      insert into ${MIGRATION_TABLE} (filename, checksum, applied_via)
      values ($1, $2, $3)
      on conflict (filename) do update
      set checksum = excluded.checksum,
          applied_via = excluded.applied_via,
          applied_at = now()
    `,
    [filename, checksum, appliedVia],
  );
}

export async function applySqlMigrations(
  client: SqlClient,
  options: {
    migrationsDir?: string;
    log?: Pick<typeof logger, "info" | "warn">;
  } = {},
): Promise<{ executed: string[]; backfilled: string[] }> {
  const migrationsDir = options.migrationsDir ?? MIGRATIONS_DIR;
  const log = options.log ?? logger;

  await ensureMigrationJournal(client);
  const applied = await loadAppliedMigrations(client);
  const files = await listMigrationFiles(migrationsDir);

  const executed: string[] = [];
  const backfilled: string[] = [];

  for (const filename of files) {
    const migration = await readMigrationFile(migrationsDir, filename);
    const existing = applied.get(filename);
    if (existing?.checksum === migration.checksum) {
      continue;
    }

    if (await migrationAlreadySatisfied(client, filename)) {
      await recordMigration(client, filename, migration.checksum, "backfilled");
      backfilled.push(filename);
      log.info({ filename }, "Backfilled migration journal entry");
      continue;
    }

    await client.query("begin");
    try {
      for (const statement of migration.statements) {
        await client.query(statement);
      }
      await recordMigration(client, filename, migration.checksum, "executed");
      await client.query("commit");
      executed.push(filename);
      log.info({ filename }, "Applied migration");
    } catch (error) {
      await client.query("rollback");
      throw error;
    }
  }

  return { executed, backfilled };
}

export async function ensureDatabaseSchema(connectionString: string): Promise<{
  executed: string[];
  backfilled: string[];
}> {
  const pool = new pg.Pool({ connectionString });
  try {
    return await applySqlMigrations(pool);
  } finally {
    await pool.end();
  }
}
