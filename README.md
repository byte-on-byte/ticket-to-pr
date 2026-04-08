Abhishek Sheoran

# ticket-to-pr

An autonomous pipeline that turns support tickets into draft pull requests. Plug in a ticket source (Zendesk, Google Chat), point it at your GitHub repos, and let AI triage, write code, validate, and open a PR — all without human intervention.

## How it works

```
Ticket Source           Pre-coding Pipeline         Agent Execution           Output
(Zendesk / GChat)       (Orchestrator)              (Worker)                  (Ingestion)

  webhook POST          1. Triage (classify)        Run coding agent          Draft PR created
       |                2. Repo Resolver             in dev environment        Labels: ai-generated
       v                3. Environment Setup         (Local/Docker/SSH/E2B)    Reply in thread
  Ingestion Service     4. Context Assembly               |
  normalize + persist   5. Agent Launch                   v
       |                      |                     Detect outcome:
       v                      v                     - pr_created  -> PR
  [ticket.created]      [agent.execute]             - needs_input -> ask user
                                                    - resolved    -> reply
                                                          |
                                                          v
                                                    [agent.result] -> Dispatch
```

### Pipeline stages

| Stage | What it does |
|-------|-------------|
| **Triage** | LLM classifies the ticket as `bug`, `feature`, `config_issue`, or `unknown`. Config issues with high confidence get resolved immediately (no PR needed). |
| **Repo Resolver** | Matches the ticket to the right repo(s) using stored repo profiles (tech stack, key directories, common issue types). Single-repo tenants skip the LLM call. |
| **Environment Setup** | Provisions a dev environment (Local, Docker, SSH, or E2B), clones target repos, installs dependencies. Creates an agent session for tracking. |
| **Context Assembly** | Reads README/CLAUDE.md/CONTRIBUTING.md from the cloned repos, generates a file tree, and builds the context window for the agent. |
| **Agent Launch** | Builds the full prompt, resolves coding agent credentials, and enqueues an `agent.execute` job for the long-running worker. |

### Agent execution

The agent worker runs separately with long timeouts (up to 30-60 minutes per job). It:

1. Reconnects to the provisioned environment
2. Runs the coding agent (Codex, Claude Code, or OpenCode) with the full prompt
3. Reads `_result.json` from the environment to detect the outcome
4. Publishes the result to `agent.result` for output dispatch

### Agent outcomes

| Outcome | What happens |
|---------|-------------|
| `pr_created` | Agent pushed code and/or created a PR. Ingestion creates the draft PR (if agent didn't) and notifies the ticket source. |
| `resolved` | Ticket was a question or config issue. Agent's response is sent back to the ticket thread. |
| `needs_input` | Agent needs clarification. The question is posted to the ticket thread. When the user replies, the agent resumes (via `agent.resume` queue) with the answer. The environment stays alive between question and answer. |
| `failed` | Agent failed. Error is recorded and the ticket source is notified. |

### Output dispatch

After the agent completes, results are dispatched in two phases:

1. **Action channels** (sequential) — GitHub PR creation via the Git Data API. Creates branch, blobs, tree, commit, and a draft PR with `ai-generated` + `ticket-to-pr` labels.
2. **Notification channels** (parallel) — Replies in the original Zendesk ticket or Google Chat thread with the PR link and status.

## Architecture

```
packages/
  ingestion/         TypeScript (Fastify + BullMQ + Drizzle)
                     Webhooks, output dispatch, admin UI, CLI setup wizard

  orchestrator/      Python (BullMQ + SQLAlchemy + OpenAI)
                     Pipeline stages, agent worker, environment backends

  shared/schemas/    JSON Schema contracts between the two services
```

**Infrastructure:** Redis (BullMQ queues) + PostgreSQL (shared database)

### Queue topology

| Queue | Direction | Purpose |
|-------|-----------|---------|
| `ticket.created` | Ingestion -> Orchestrator | New support tickets |
| `agent.execute` | Orchestrator -> Worker | Run coding agent in environment |
| `agent.resume` | Ingestion -> Worker | Resume agent after user answers a question |
| `agent.result` | Worker -> Ingestion | Completed results for PR creation + notifications |

### Dev environment backends

Coding agents run inside configurable environments:

| Backend | How it works |
|---------|-------------|
| **Local** | Subprocess on the host machine. No isolation, good for development. |
| **Docker** | Spins up a container with the repo cloned inside. Configurable image and memory. |
| **SSH** | Connects to a remote server. Configurable host, port, username, and private key. |
| **E2B** | Cloud sandbox via E2B API. Configurable template and timeout. |

Environments are configured per-tenant in the `environment_configs` table. Each has a backend type, connection config, and can be marked as the default.

## Quick start

### Prerequisites

- Node.js 20+
- Python 3.11+
- Docker (for Redis + PostgreSQL)
- An OpenAI API key (for triage + repo resolution)
- One of: Codex, Claude Code, or OpenCode (for the coding agent)

### 1. Start infrastructure

```bash
docker compose up -d    # Starts Redis + PostgreSQL
```

### 2. Install dependencies

```bash
# Ingestion
cd packages/ingestion
npm install

# Orchestrator
cd packages/orchestrator
pip install -r requirements.txt
```

### 3. Set up the database

```bash
cd packages/ingestion
cp ../../.env.example .env    # Edit with your DATABASE_URL
npm run db:push               # Push schema to PostgreSQL
```

### 4. Run the setup wizard

```bash
cd packages/ingestion
npm run setup
```

The wizard walks you through configuring everything interactively:

```
  ticket-to-pr Setup Wizard

? Tenant ID: default
? Service base URL: http://localhost:3000
? What would you like to configure?
  GitHub          — Create a GitHub App for PR creation
  Zendesk         — Connect Zendesk for ticket ingestion
  Google Chat     — Connect Google Chat for ticket ingestion
  Coding Agent    — Select and configure a coding agent
  Dev Environment — Configure where the agent runs
  ─── Finish setup
```

Pick one item at a time. After each configuration, you return to the menu. Configured items show a green checkmark. Select "Finish setup" when done.

Alternatively, use the **admin UI** at `http://localhost:3000/admin/` for a browser-based setup experience.

### 5. Start the services

```bash
# Terminal 1: Ingestion service (webhooks + admin UI)
cd packages/ingestion
npm run dev

# Terminal 2: Orchestrator (pipeline + agent worker)
cd packages/orchestrator
python -m src.main
```

### 6. Send a test ticket

```bash
./scripts/send-test-ticket.sh bug      # Bug report
./scripts/send-test-ticket.sh feature  # Feature request
./scripts/send-test-ticket.sh config   # Config question
```

## Setup options

### Interactive setup (CLI wizard)

```bash
cd packages/ingestion && npm run setup
```

You can configure any combination of:
- **GitHub** — Create a new GitHub App via the manifest flow (requires a public URL or tunnel) or enter existing App credentials manually
- **Zendesk** — Enter subdomain, email, and API token. Validates credentials and creates the webhook automatically
- **Google Chat** — Upload a service account key or use the guided OAuth flow
- **Coding Agent** — Choose Codex, Claude Code, or OpenCode and provide API credentials
- **Dev Environment** — Choose Local, Docker, SSH, or E2B with backend-specific config (SSH host, E2B API key, Docker image, etc.)

### Admin UI

Visit `http://localhost:3000/admin/?tenantId=<your-tenant-id>` after starting the ingestion service. The admin UI provides:

- Integration cards with connect/disconnect/health check for each source
- Coding agent setup with device code flows (Codex, OpenCode) and API key entry
- Dev environment management — add/edit/delete/test environments with backend-specific forms
- Agent session monitoring — view status, cancel running sessions

### Non-interactive setup

For CI/CD or automated deployments, set environment variables and run:

```bash
cd packages/ingestion && npm run setup -- --non-interactive
```

All configuration is read from env vars. See [Configuration](#configuration) for the full list.

## Configuration

All configuration is via environment variables. See `.env.example` for the full list.

### Required

| Variable | Description |
|----------|-------------|
| `DATABASE_URL` | PostgreSQL connection string |
| `REDIS_HOST` | Redis host (default: `localhost`) |
| `OPENAI_API_KEY` | OpenAI API key (triage, repo resolution, image description) |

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
| `CODING_AGENT` | Backend to use: `codex`, `claude`, or `opencode` |
| `CODEX_API_KEY` | API key for Codex |
| `ANTHROPIC_API_KEY_AGENT` | API key for Claude Code agent |
| `OPENCODE_API_KEY` | API key for OpenCode |
| `OPENAI_MODEL` | Model for triage/resolution (default: `gpt-4o`) |

### Dev environment (non-interactive)

| Variable | Description |
|----------|-------------|
| `DEFAULT_ENVIRONMENT_BACKEND` | `local`, `docker`, `ssh`, or `e2b` |
| `SSH_HOST` | SSH hostname (required for ssh backend) |
| `SSH_PORT` | SSH port (default: 22) |
| `SSH_USERNAME` | SSH username (default: ubuntu) |
| `SSH_PRIVATE_KEY_PATH` | Path to SSH private key file |
| `E2B_API_KEY` | E2B API key (required for e2b backend) |
| `E2B_TEMPLATE_ID` | E2B sandbox template |
| `DOCKER_IMAGE` | Docker image for agent container |
| `DOCKER_MEMORY_MB` | Container memory limit in MB |

### Service

| Variable | Description |
|----------|-------------|
| `PORT` | Ingestion service port (default: `3000`) |
| `ENCRYPTION_KEY` | 64-char hex string for AES-256-GCM credential encryption |
| `SERVICE_BASE_URL` | Public URL for webhooks (e.g., `https://your-domain.com`) |
| `AGENT_TIMEOUT_SECONDS` | Max time for agent execution (default: `1800`) |
| `ENABLE_FOLLOW_UPS` | Enable follow-up PR flow on thread replies (default: `true`) |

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
| `tenants` | Multi-tenant registry with GitHub installation IDs and active coding agent |
| `tickets` | Ingested tickets (deduplicated by source + external ID, tracks status including `awaiting_input`) |
| `repo_profiles` | Per-tenant repo metadata: tech stack, lint/test commands, key directories |
| `source_connections` | Maps external sources (Zendesk subdomain, GChat space) to tenants |
| `integration_configs` | Encrypted credentials for all integrations (GitHub, Zendesk, GChat, coding agents) |
| `environment_configs` | Dev environment definitions: backend type, connection config, default flag |
| `agent_sessions` | Active agent sessions: status, environment ID, pending questions, resume count |
| `agent_runs` | Historical audit log: diffs, files changed, PR URLs, cost, duration |
| `setup_sessions` | Temporary OAuth/setup flow state |

## Project structure

```
ticket-to-pr/
  docker-compose.yml              Redis + PostgreSQL
  .env.example                    Configuration template
  CLAUDE.md                       AI agent context (code conventions, patterns)
  scripts/
    send-test-ticket.sh           Manual test ticket sender
  eval/
    runner.py                     End-to-end evaluation harness
    test-tickets.json             Test scenarios
  packages/
    ingestion/                    TypeScript (Fastify + BullMQ + Drizzle)
      src/
        sources/                  Webhook handlers (Zendesk, GChat)
        outputs/                  PR creation + notifications (GitHub, Zendesk, GChat)
        queue/                    BullMQ producer + result worker
        db/                       Drizzle schema
        integrations/             Integration providers (GitHub, Zendesk, GChat, coding agents)
        services/                 Encryption, credential resolver, tenant resolver, follow-up detector
        admin/                    Admin API routes + browser UI (Alpine.js)
        cli/                      Setup wizard + per-integration configuration flows
        webhooks/                 GitHub App installation handler
    orchestrator/                 Python (BullMQ + SQLAlchemy + OpenAI)
      src/
        stages/                   Triage, repo resolver, environment setup, context assembly,
                                  agent launch, validation, result collection
        workers/                  Long-running agent executor (execute + resume)
        environments/             Local, Docker, SSH, E2B backends
        sessions/                 Session lifecycle manager + health monitor
        coding_agents/            Environment-based coding agent runner
        repo_registry/            Repo lookup + LLM-powered multi-repo resolution
        services/                 GitHub auth, repo profiler, credential reader
        jobs/                     Repo sync cron job
    shared/schemas/               Cross-language JSON Schema contracts
      agent-execute.json          Agent execution payload
      agent-result.json           Agent result payload
      agent-resume.json           Agent resume payload (needs_input flow)
```
