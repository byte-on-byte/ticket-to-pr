# ticket-to-pr

An autonomous pipeline that turns support tickets into draft pull requests. Plug in a ticket source (Zendesk, Google Chat), point it at your GitHub repos, and let AI triage, write code, validate, and open a PR — all without human intervention.

## How it works

```
Ticket Source                Pipeline                          Output
(Zendesk / GChat)            (Orchestrator)                    (GitHub / Notifications)

  webhook POST               1. Triage (LLM classify)          Draft PR created
       |                      2. Repo Resolver (match repos)    Labels: ai-generated
       v                      3. Context Assembly (clone)       Reply in source thread
  Ingestion Service           4. Coding Agent (Codex/Claude)
  normalize + enqueue         5. Validation (lint + test)
       |                           |
       v                           v
    [Redis queue]  -------->  [Redis queue]  -------->  PR + Notification
   ticket.created             agent.result
```

### Pipeline stages

| Stage | What it does |
|-------|-------------|
| **Triage** | LLM classifies the ticket as `bug`, `feature`, `config_issue`, or `unknown`. Config issues with high confidence get resolved immediately (no PR needed). |
| **Repo Resolver** | Matches the ticket to the right repo(s) using stored repo profiles (tech stack, key directories, common issue types). Single-repo tenants skip the LLM call. |
| **Context Assembly** | Clones target repos into a sandbox, reads README/CLAUDE.md/CONTRIBUTING.md, generates a file tree. |
| **Coding** | Runs a coding agent (Codex, Claude Code, or OpenCode) with full repo context and the ticket thread. Collects git diffs. |
| **Validation** | Safety checks (no secrets, size limits, no binaries), then runs lint and test commands from the repo profile. Failures retry up to 3 times with error feedback. |

### Output dispatch

After the pipeline completes, the result is dispatched in two phases:

1. **Action channels** (sequential) — GitHub PR creation via the Git Data API. Creates branch, blobs, tree, commit, and a draft PR with `ai-generated` + `ticket-to-pr` labels.
2. **Notification channels** (parallel) — Replies in the original Zendesk ticket or Google Chat thread with the PR link and status.

## Architecture

```
packages/
  ingestion/         TypeScript (Fastify + BullMQ + Drizzle)
                     Webhook ingestion, output dispatch, GitHub App onboarding

  orchestrator/      Python (BullMQ + SQLAlchemy + OpenAI)
                     Pipeline stages, coding agents, sandbox execution

  shared/schemas/    JSON Schema contracts between the two services
```

**Infrastructure:** Redis (BullMQ queues) + PostgreSQL (tickets, tenants, repo profiles, audit logs)

## Quick start

### Prerequisites

- Node.js 20+
- Python 3.11+
- Docker (for Redis + PostgreSQL)
- A GitHub App (for repo access + PR creation)
- An OpenAI API key (for triage + repo resolution)
- One of: Codex CLI, Claude Code, or OpenCode (for the coding agent)

### 1. Start infrastructure

```bash
docker compose up -d
```

### 2. Configure environment

```bash
cp .env.example packages/ingestion/.env
cp .env.example packages/orchestrator/.env
```

Edit both `.env` files with your credentials. See [Configuration](#configuration) below.

### 3. Set up the database

```bash
cd packages/ingestion
npm install
npm run db:push
```

### 4. Start the services

```bash
# Terminal 1: Ingestion service
cd packages/ingestion
npm run dev

# Terminal 2: Orchestrator
cd packages/orchestrator
pip install -r requirements.txt
python -m src.main
```

### 5. Send a test ticket

```bash
# Via the test script (Zendesk format)
./scripts/send-test-ticket.sh bug

# Or via curl (see scripts/send-test-ticket.sh for examples)
```

## Configuration

All configuration is via environment variables. See `.env.example` for the full list.

### Required

| Variable | Description |
|----------|-------------|
| `DATABASE_URL` | PostgreSQL connection string |
| `REDIS_HOST` | Redis host (default: `localhost`) |
| `OPENAI_API_KEY` | OpenAI API key (triage, repo resolution, image description) |
| `GITHUB_APP_ID` | GitHub App ID |
| `GITHUB_APP_PRIVATE_KEY_PATH` | Path to GitHub App private key (.pem) |

### Ticket sources

#### Zendesk

| Variable | Description |
|----------|-------------|
| `ZENDESK_SUBDOMAIN` | Your Zendesk subdomain |
| `ZENDESK_EMAIL` | Agent email for API auth |
| `ZENDESK_API_TOKEN` | Zendesk API token |
| `ZENDESK_WEBHOOK_SECRET` | Shared secret for HMAC webhook verification |

#### Google Chat

| Variable | Description |
|----------|-------------|
| `GCHAT_WEBHOOK_TOKEN` | Token for webhook verification (you generate this) |
| `GCHAT_SERVICE_ACCOUNT_KEY_PATH` | Path to GCP service account JSON key |
| `GCHAT_TENANT_ID` | Override tenant ID for all GChat messages (optional) |

### Coding agent

| Variable | Description |
|----------|-------------|
| `CODING_AGENT` | Backend to use: `codex` (default), `claude`, or `opencode` |
| `CODEX_API_KEY` | API key for Codex (or use `codex login` for OAuth) |
| `ANTHROPIC_API_KEY` | API key for Claude backend |
| `OPENAI_MODEL` | Model for triage/resolution (default: `gpt-4o`) |

### Pipeline tuning

| Variable | Description |
|----------|-------------|
| `CODING_TIMEOUT_SECONDS` | Max time for coding agent (default: `300`) |
| `MAX_VALIDATION_ATTEMPTS` | Retry limit for lint/test failures (default: `3`) |
| `SKIP_LINT` | Skip lint validation (default: `false`) |
| `SKIP_TESTS` | Skip test validation (default: `false`) |
| `SANDBOX_PROVIDER` | `local` (default) or `e2b` |

## Tenant onboarding

Tenants are automatically created when a GitHub App is installed on an organization:

1. Install the GitHub App on your org
2. The `installation.created` webhook fires
3. Ingestion service creates a tenant and seeds repo profiles
4. The repo sync job (`python -m src.jobs.repo_sync`) generates LLM-powered profiles for each repo

For Google Chat, set `GCHAT_TENANT_ID` to your tenant ID so messages route to the right repos.

## Database schema

| Table | Purpose |
|-------|---------|
| `tenants` | Multi-tenant registry with GitHub installation IDs |
| `tickets` | Ingested tickets (deduplicated by source + external ID) |
| `repo_profiles` | Per-tenant repo metadata: tech stack, lint/test commands, key directories |
| `agent_runs` | Audit log: diffs, files changed, PR URLs, cost, duration |

## Evaluation

```bash
# Start both services, then:
cd eval
python runner.py
```

Runs 4 test scenarios (bug, feature, config issue, ambiguous) and checks webhook acceptance.

## Project structure

```
ticket-to-pr/
  docker-compose.yml          Redis + PostgreSQL
  .env.example                Configuration template
  scripts/
    send-test-ticket.sh       Manual test ticket sender
  eval/
    runner.py                 End-to-end evaluation harness
    test-tickets.json         Test scenarios
  packages/
    ingestion/                TypeScript service
      src/
        sources/              Webhook handlers (Zendesk, GChat)
        outputs/              PR creation + notifications
        queue/                BullMQ producer + result worker
        db/                   Drizzle schema + migrations
        webhooks/             GitHub App onboarding
    orchestrator/             Python service
      src/
        stages/               Triage, repo resolver, context, coding, validation
        coding_agents/        Codex, Claude, OpenCode backends
        sandbox/              Local + E2B execution environments
        repo_registry/        Repo lookup + LLM-powered multi-repo resolution
        services/             GitHub auth, repo profiler
        jobs/                 Repo sync cron job
    shared/schemas/           Cross-language JSON Schema contracts
```
