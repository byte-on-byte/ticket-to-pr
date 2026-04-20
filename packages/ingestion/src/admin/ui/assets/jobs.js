/* global Alpine */

document.addEventListener("alpine:init", () => {
  Alpine.data("jobsDashboard", () => ({
    jobs: [],
    loading: true,
    error: null,
    page: 1,
    pageSize: 30,
    totalCount: 0,
    selectedId: null,
    detail: null,
    detailLoading: false,
    detailError: null,
    logTab: "result",
    pollTimer: null,
    detailPollTimer: null,
    streaming: false,
    streamLines: [],
    streamSource: null,
    streamSessionId: null,
    streamTicketId: null,
    streamSeenSeqs: null,
    stageProgress: {},

    // Prompt-echo filtering state (reset per stream)
    _inPromptEcho: false,
    _promptEchoCount: 0,
    _seenAssistant: false,
    _inSessionHeader: false,
    // Tool block & dedup state (reset per stream)
    _inToolBlock: false,
    _toolBlockLineCount: 0,
    _contentFingerprints: null,

    stats: { total: 0, running: 0, completed: 0, failed: 0 },

    async init() {
      await this.loadJobs();
      this.pollTimer = setInterval(() => this.loadJobs(true), 3000);

      // Wire up navbar refresh button (outside Alpine scope)
      const refreshBtn = document.getElementById("jobs-refresh-btn");
      if (refreshBtn) refreshBtn.addEventListener("click", () => this.loadJobs());
    },

    async loadJobs(silent = false) {
      if (!silent) this.loading = true;
      this.error = null;
      try {
        const offset = (this.page - 1) * this.pageSize;
        const res = await fetch(
          `/api/admin/jobs?limit=${this.pageSize}&offset=${offset}`,
        );
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        this.jobs = data.jobs;
        this.totalCount = data.totalCount;
        this.stats = data.stats;
      } catch (err) {
        if (!silent) this.error = `Failed to load jobs: ${err.message}`;
      } finally {
        if (!silent) this.loading = false;
      }
    },

    // ---- Selection & detail ----

    _stageRevealTimers: [],

    async selectJob(ticketId) {
      if (this.selectedId === ticketId) {
        this.selectedId = null;
        this.detail = null;
        this.stopDetailPoll();
        this.stopStream();
        this.streamLines = [];
        this.stageProgress = {};
        this._cancelStageReveal();
        this.logTab = "result";
        return;
      }
      this.stopStream();
      this.streamLines = [];
      this.stageProgress = {};
      this._cancelStageReveal();
      const job = this.jobs.find((j) => j.ticketId === ticketId);
      const isActive = job && ["pending", "running", "setup", "awaiting_input", "processing"].includes(job.status);
      this.logTab = isActive ? "stream" : "result";
      this.selectedId = ticketId;
      await this.loadDetail(ticketId, false, isActive);
      this.startDetailPoll(ticketId);
      if (isActive) this.startTicketStream(ticketId);
    },

    _cancelStageReveal() {
      for (const t of this._stageRevealTimers) clearTimeout(t);
      this._stageRevealTimers = [];
    },

    async loadDetail(ticketId, silent = false, skipHydrate = false) {
      if (!silent) this.detailLoading = true;
      this.detailError = null;
      try {
        const res = await fetch(`/api/admin/jobs/${ticketId}/detail`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        this.detail = await res.json();
        // On first load do progressive reveal; silent polls skip re-animation
        if (!skipHydrate && !silent) {
          this.hydrateStageProgressFromDetail();
        }
      } catch (err) {
        if (!silent) this.detailError = `Failed to load: ${err.message}`;
      } finally {
        if (!silent) this.detailLoading = false;
      }
    },

    startDetailPoll(ticketId) {
      this.stopDetailPoll();
      this.detailPollTimer = setInterval(() => {
        if (this.selectedId === ticketId) {
          this.loadDetail(ticketId, true);
        }
      }, 3000);
    },

    stopDetailPoll() {
      if (this.detailPollTimer) {
        clearInterval(this.detailPollTimer);
        this.detailPollTimer = null;
      }
    },

    // ---- Live output streaming ----

    startStream() {
      if (!this.selectedId) return;
      this.startTicketStream(this.selectedId);
    },

    _resetPromptFilter() {
      this._inPromptEcho = false;
      this._promptEchoCount = 0;
      this._seenAssistant = false;
      this._inSessionHeader = false;
      this._inToolBlock = false;
      this._toolBlockLineCount = 0;
      this._contentFingerprints = new Set();
    },

    _classifyChunk(text) {
      const t = (text || "").trim();

      // Codex session header lines (model, workdir, etc.) — collapse
      if (/^OpenAI Codex\s+v[\d.]+/.test(t) || /^Claude Code\s+v[\d.]+/.test(t)) {
        this._inSessionHeader = true;
        return "header";
      }
      if (this._inSessionHeader) {
        if (t === "--------") return "header";
        if (/^(workdir|model|provider|approval|sandbox|reasoning|session id):/.test(t)) return "header";
        this._inSessionHeader = false;
      }

      // Prompt echo detection
      if (!this._inPromptEcho) {
        if (t === "user" || t.startsWith("You are fixing a support ticket")) {
          this._inPromptEcho = true;
          this._promptEchoCount = 0;
          return "prompt";
        }
        return "show";
      }
      this._promptEchoCount++;
      if (t === "assistant") {
        this._inPromptEcho = false;
        this._seenAssistant = true;
        return "prompt_end";
      }
      return "prompt";
    },

    startTicketStream(ticketId) {
      if (!ticketId) return;
      if (this.streamSource && this.streamTicketId === ticketId) return;

      this.stopStream();
      this.streamLines = [];
      this.streamSeenSeqs = new Set();
      this.streamTicketId = ticketId;
      this.streaming = true;
      this._resetPromptFilter();
      this._cancelStageReveal();

      // Buffer for history replay — stage events get staggered reveal
      let replayBuffer = [];
      let replayDone = false;

      const es = new EventSource(`/api/admin/tickets/${ticketId}/stream`);
      this.streamSource = es;

      const pushSystem = (msg, text) => {
        this.streamLines.push({
          seq: msg.seq || `sys-${Date.now()}-${Math.random()}`,
          kind: "system",
          text,
          timestamp: msg.timestamp || Date.now() / 1000,
        });
      };

      const processMsg = (msg) => {
        if (msg.type === "chunk") {
          const text = (msg.text || "").replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "");
          const cls = this._classifyChunk(text);
          if (cls === "header") return;
          if (cls === "prompt") return;
          if (cls === "prompt_end") {
            if (this._promptEchoCount > 0) {
              pushSystem(msg, `Prompt sent to agent (${this._promptEchoCount} lines — see Prompt tab)`);
            }
            return;
          }

          const trimmed = text.trim();
          if (!trimmed) return;

          // Detect tool markers: [Bash], [Read], [Write], [Edit], etc.
          const toolMatch = trimmed.match(/^\[(Bash|Read|Write|Edit|Glob|Grep|WebFetch|Task|NotebookEdit|Agent)\]$/);
          if (toolMatch) {
            this._inToolBlock = true;
            this._toolBlockLineCount = 0;
            this.streamLines.push({
              seq: msg.seq,
              kind: "tool-marker",
              text: toolMatch[1],
              timestamp: msg.timestamp,
            });
            return;
          }

          // Detect tool command lines (emitted by parser as "  $ command")
          if (this._inToolBlock && trimmed.startsWith("$ ")) {
            this.streamLines.push({
              seq: msg.seq,
              kind: "tool-cmd",
              text: trimmed.substring(2),
              timestamp: msg.timestamp,
            });
            return;
          }

          // Tool output: indented lines after a tool marker
          if (this._inToolBlock && text.startsWith("  ")) {
            this._toolBlockLineCount++;
            // "(same output as before)" from parser dedup
            if (trimmed === "(same output as before)") {
              this.streamLines.push({
                seq: msg.seq,
                kind: "collapsed",
                text: "same output as before",
                timestamp: msg.timestamp,
              });
              return;
            }
            // Collapse tool output after 10 lines
            if (this._toolBlockLineCount > 10) {
              if (this._toolBlockLineCount === 11) {
                this.streamLines.push({
                  seq: msg.seq,
                  kind: "collapsed",
                  text: "output truncated",
                  timestamp: msg.timestamp,
                });
              }
              return;
            }
            this.streamLines.push({
              seq: msg.seq,
              kind: "tool-output",
              text: trimmed,
              timestamp: msg.timestamp,
            });
            return;
          }

          // Non-indented text ends tool block
          if (this._inToolBlock) {
            this._inToolBlock = false;
            this._toolBlockLineCount = 0;
          }

          // Content dedup: skip nearly identical chunks
          if (trimmed.length > 80) {
            const fp = trimmed.substring(0, 120);
            if (this._contentFingerprints.has(fp)) return;
            this._contentFingerprints.add(fp);
            if (this._contentFingerprints.size > 200) {
              const first = this._contentFingerprints.values().next().value;
              this._contentFingerprints.delete(first);
            }
          }

          // Stderr
          if (msg.stream === "stderr") {
            this.streamLines.push({
              seq: msg.seq,
              kind: "stderr",
              text: trimmed,
              timestamp: msg.timestamp,
            });
            return;
          }

          // Agent narration (default)
          this.streamLines.push({
            seq: msg.seq,
            kind: "narration",
            text: trimmed,
            timestamp: msg.timestamp,
          });
        } else if (msg.type === "stage_start") {
          this.upsertStageProgress(msg.stage, {
            status: "active",
            startedAt: msg.started_at || null,
          });
          pushSystem(msg, `Stage started: ${this.stageLabel(msg.stage)}`);
        } else if (msg.type === "stage_complete") {
          this.upsertStageProgress(msg.stage, {
            status: "completed",
            startedAt: msg.started_at || null,
            durationMs: msg.duration_ms || null,
            output: msg.output || {},
          });
          const dur = msg.duration_ms ? ` (${this.fmtMs(msg.duration_ms)})` : "";
          let detail = "";
          if (msg.output) {
            if (msg.stage === "repo_resolver" && msg.output.target_repos?.length)
              detail = ` → ${msg.output.target_repos.join(", ")}`;
            else if (msg.stage === "agent_launch" && msg.output.backend)
              detail = ` → ${msg.output.backend}`;
          }
          pushSystem(msg, `Stage completed: ${this.stageLabel(msg.stage)}${dur}${detail}`);
        } else if (msg.type === "stage_failed") {
          this.upsertStageProgress(msg.stage, {
            status: "failed",
            durationMs: msg.duration_ms || null,
            error: msg.error || null,
          });
          pushSystem(msg, `Stage failed: ${this.stageLabel(msg.stage)} — ${msg.error || "unknown error"}`);
        } else if (msg.type === "stage_skipped") {
          this.upsertStageProgress(msg.stage, { status: "skipped" });
        } else if (msg.type === "pipeline_start") {
          pushSystem(msg, "Pipeline started");
        } else if (msg.type === "pipeline_failed") {
          pushSystem(msg, `Pipeline failed: ${msg.error || "unknown error"}`);
        } else if (msg.type === "agent_start") {
          pushSystem(msg, `Agent started — ${msg.backend || "unknown"} (${msg.phase || "coding"})`);
        } else if (msg.type === "agent_phase") {
          pushSystem(msg, `Agent phase: ${msg.phase}`);
        } else if (msg.type === "agent_enqueued") {
          pushSystem(msg, "Agent execution enqueued");
        } else if (msg.type === "agent_complete") {
          pushSystem(msg, `Agent finished — outcome: ${msg.outcome || "unknown"}`);
        }
      };

      const flushReplayBuffer = () => {
        replayDone = true;
        if (replayBuffer.length === 0) return;

        // Separate stage events from non-stage events.
        // Stage events get staggered reveal; others apply immediately.
        const stageEvents = [];
        const otherEvents = [];
        for (const msg of replayBuffer) {
          if (msg.type?.startsWith("stage_")) {
            stageEvents.push(msg);
          } else {
            otherEvents.push(msg);
          }
        }
        replayBuffer = [];

        for (const msg of otherEvents) processMsg(msg);

        // Stagger stage events 300ms apart for progressive reveal
        const STAGE_DELAY = 300;
        stageEvents.forEach((msg, i) => {
          const timer = setTimeout(() => {
            processMsg(msg);
            this.$nextTick(() => {
              const viewer = this.$refs.streamViewer;
              if (viewer) viewer.scrollTop = viewer.scrollHeight;
            });
          }, i * STAGE_DELAY);
          this._stageRevealTimers.push(timer);
        });
      };

      // SSE history arrives in a burst; debounce then flush
      let replayFlushTimer = null;
      const scheduleFlush = () => {
        if (replayFlushTimer) clearTimeout(replayFlushTimer);
        replayFlushTimer = setTimeout(flushReplayBuffer, 50);
      };

      es.onmessage = (e) => {
        try {
          const msg = JSON.parse(e.data);
          if (msg.seq && this.streamSeenSeqs.has(msg.seq)) return;
          if (msg.seq) this.streamSeenSeqs.add(msg.seq);

          if (msg.type === "done") {
            if (!replayDone) {
              if (replayFlushTimer) clearTimeout(replayFlushTimer);
              flushReplayBuffer();
            }
            this.streaming = false;
            es.close();
            this.streamSource = null;
            return;
          }

          // During history replay, buffer events for staggered reveal
          if (!replayDone) {
            replayBuffer.push(msg);
            scheduleFlush();
            return;
          }

          // Live messages — process immediately
          processMsg(msg);
          this.$nextTick(() => {
            const viewer = this.$refs.streamViewer;
            if (viewer) viewer.scrollTop = viewer.scrollHeight;
          });
        } catch { /* ignore */ }
      };

      es.onerror = () => {
        this.streaming = false;
        es.close();
        this.streamSource = null;
      };
    },

    stopStream() {
      if (this.streamSource) {
        this.streamSource.close();
        this.streamSource = null;
      }
      this.streaming = false;
      this.streamSessionId = null;
      this.streamTicketId = null;
    },

    upsertStageProgress(stageName, patch) {
      const current = this.stageProgress[stageName] || {};
      this.stageProgress = {
        ...this.stageProgress,
        [stageName]: { ...current, ...patch },
      };
    },

    hydrateStageProgressFromDetail() {
      const summary = this.detail?.sessions?.[0]?.pipelineSummary || this.detail?.sessions?.[0]?.pipeline_summary;
      if (!summary || !Array.isArray(summary.stages)) return;

      this._cancelStageReveal();

      const stages = summary.stages.filter((s) => s?.name);
      if (stages.length === 0) return;

      // Progressive reveal: show each stage 300ms apart
      const STAGE_DELAY = 300;
      stages.forEach((stage, i) => {
        const timer = setTimeout(() => {
          this.upsertStageProgress(stage.name, {
            status: stage.status || "pending",
            startedAt: stage.started_at || null,
            durationMs: stage.duration_ms || null,
            output: stage.output || null,
            error: stage.error || null,
          });
        }, i * STAGE_DELAY);
        this._stageRevealTimers.push(timer);
      });
    },

    formatStreamTs(ts) {
      if (!ts) return "";
      const d = new Date(ts * 1000);
      const hh = String(d.getHours()).padStart(2, "0");
      const mm = String(d.getMinutes()).padStart(2, "0");
      const ss = String(d.getSeconds()).padStart(2, "0");
      return `${hh}:${mm}:${ss}`;
    },

    // Current selected job from list
    get selectedJob() {
      if (!this.selectedId) return null;
      return this.jobs.find((j) => j.ticketId === this.selectedId) || null;
    },

    get selectedRun() {
      return this.detail?.runs?.[0] || null;
    },

    get selectedRunProjection() {
      const run = this.selectedRun;
      if (!run) return null;
      return this.detail?.runProjections?.[run.id] || null;
    },

    get selectedRunTimeline() {
      return this.selectedRunProjection?.timeline || [];
    },

    get selectedRunArtifacts() {
      return this.selectedRunProjection?.artifacts || [];
    },

    // ---- Pipeline stages ----

    allStages: [
      "repo_resolver",
      "environment_setup",
      "context_assembly",
      "agent_launch",
      "execution",
      "result",
    ],

    preStages: [
      "repo_resolver",
      "environment_setup",
      "context_assembly",
      "agent_launch",
    ],

    stageLabel(s) {
      return (
        {
          repo_resolver: "Resolve Repo",
          environment_setup: "Setup Env",
          context_assembly: "Context",
          agent_launch: "Launch",
          execution: "Agent Run",
          result: "Result",
        }[s] || s
      );
    },

    stageDescription(s) {
      return (
        {
          repo_resolver: "Identify the target repository",
          environment_setup: "Clone repo and provision environment",
          context_assembly: "Read README, CLAUDE.md, file structure",
          agent_launch: "Prepare prompt and resolve credentials",
          execution: "Coding agent writes the fix / feature",
          result: "Create pull request and notify",
        }[s] || ""
      );
    },

    stageState(job, stageName) {
      if (this.selectedId === job.ticketId && this.stageProgress[stageName]?.status) {
        const mapped = {
          running: "active",
          completed: "completed",
          failed: "failed",
          skipped: "completed",
          active: "active",
          pending: "pending",
        };
        return mapped[this.stageProgress[stageName].status] || "pending";
      }
      const hasSession = !!job.sessionId || !!job.sessionStatus;
      const hasRun = !!job.runStatus;
      const completed = job.stagesCompleted || [];

      if (hasRun) {
        const terminalSuccess =
          job.runStatus === "pr_created" || job.runStatus === "resolved";
        const terminalFail = job.runStatus === "failed";

        if (this.preStages.includes(stageName)) {
          if (job.failedStage === stageName) return "failed";
          if (completed.length > 0 && !completed.includes(stageName))
            return "failed";
          return "completed";
        }

        if (stageName === "execution") {
          if (terminalSuccess) return "completed";
          if (terminalFail) {
            if (
              job.failedStage &&
              this.preStages.includes(job.failedStage)
            )
              return "pending";
            return "failed";
          }
          return "completed";
        }

        if (stageName === "result") {
          if (terminalSuccess) return "completed";
          if (terminalFail) {
            if (
              !job.failedStage ||
              !this.preStages.includes(job.failedStage)
            )
              return "failed";
            return "pending";
          }
          return "pending";
        }
      }

      if (hasSession) {
        if (this.preStages.includes(stageName)) {
          return "completed";
        }

        if (stageName === "execution") {
          if (
            job.sessionStatus === "running" ||
            job.sessionStatus === "provisioning" ||
            job.sessionStatus === "setup" ||
            job.sessionStatus === "awaiting_input"
          ) {
            return "active";
          }
          if (job.sessionStatus === "completed") return "completed";
          if (job.sessionStatus === "failed") return "failed";
          return "active";
        }

        if (stageName === "result") {
          if (job.sessionStatus === "completed") return "active";
          return "pending";
        }
      }

      if (completed.length > 0) {
        if (this.preStages.includes(stageName)) {
          if (completed.includes(stageName)) return "completed";
          if (job.failedStage === stageName) return "failed";
          const lastIdx = Math.max(
            ...this.preStages.map((s, i) =>
              completed.includes(s) ? i : -1,
            ),
            -1,
          );
          const thisIdx = this.preStages.indexOf(stageName);
          if (
            thisIdx === lastIdx + 1 &&
            job.status !== "failed" &&
            job.status !== "pending"
          )
            return "active";
          return "pending";
        }
        return "pending";
      }

      if (
        job.status === "running" ||
        job.status === "setup"
      ) {
        if (stageName === "repo_resolver") return "active";
        return "pending";
      }
      return "pending";
    },

    // ---- Stage values for detail panel ----

    stageValue(stageName) {
      const streamStage = this.stageProgress[stageName];
      if (streamStage?.output) {
        if (stageName === "repo_resolver" && streamStage.output.target_repos?.length) {
          return {
            label: "Target Repo",
            value: streamStage.output.target_repos.join(", "),
            mono: true,
          };
        }
        if (stageName === "environment_setup" && streamStage.output.backend) {
          return {
            label: "Environment",
            value: `${streamStage.output.backend}${streamStage.output.environment_id ? ` (${streamStage.output.environment_id})` : ""}`,
            mono: true,
          };
        }
        if (stageName === "context_assembly") {
          const parts = [];
          if (streamStage.output.context_length) parts.push(`${streamStage.output.context_length} chars`);
          if (streamStage.output.files_found) parts.push(`${streamStage.output.files_found} files`);
          if (parts.length) return { label: "Context", value: parts.join(", ") };
        }
        if (stageName === "agent_launch" && streamStage.output.backend) {
          return {
            label: "Agent Backend",
            value: streamStage.output.backend,
            extra: streamStage.output.prompt_length ? `Prompt: ${streamStage.output.prompt_length} chars` : null,
          };
        }
      }
      if (!this.detail) return null;
      const ticket = this.detail.ticket;
      const run = this.detail.runs?.[0];
      const session = this.detail.sessions?.[0];

      switch (stageName) {
        case "repo_resolver":
          if (run?.targetRepo) {
            return { label: "Target Repo", value: run.targetRepo, mono: true };
          }
          if (session?.result?.targetRepos) {
            const repos = session.result.targetRepos;
            return {
              label: "Target Repo",
              value: Array.isArray(repos) ? repos.join(", ") : repos,
              mono: true,
            };
          }
          return null;

        case "agent_launch":
          if (session?.agentBackend) {
            return { label: "Agent Backend", value: session.agentBackend };
          }
          return null;

        case "execution":
          if (run?.branchName) {
            return { label: "Branch", value: run.branchName, mono: true };
          }
          if (session?.result?.branchName) {
            return {
              label: "Branch",
              value: session.result.branchName,
              mono: true,
            };
          }
          return null;

        case "result":
          if (run?.prUrl) {
            return {
              label: "Pull Request",
              value: `PR #${run.prNumber || "link"}`,
              href: run.prUrl,
            };
          }
          return null;

        default:
          return null;
      }
    },

    runTimelineLabel(event) {
      if (!event) return "unknown";
      return event.label || "unknown";
    },

    // ---- Source helpers ----

    sourceIcon(s) {
      const svgs = {
        slack: '<svg viewBox="0 0 24 24" width="16" height="16" fill="#fff"><path d="M5.042 15.165a2.528 2.528 0 0 1-2.52 2.523A2.528 2.528 0 0 1 0 15.165a2.527 2.527 0 0 1 2.522-2.52h2.52v2.52zM6.313 15.165a2.527 2.527 0 0 1 2.521-2.52 2.527 2.527 0 0 1 2.521 2.52v6.313A2.528 2.528 0 0 1 8.834 24a2.528 2.528 0 0 1-2.521-2.522v-6.313zM8.834 5.042a2.528 2.528 0 0 1-2.521-2.52A2.528 2.528 0 0 1 8.834 0a2.528 2.528 0 0 1 2.521 2.522v2.52H8.834zM8.834 6.313a2.528 2.528 0 0 1 2.521 2.521 2.528 2.528 0 0 1-2.521 2.521H2.522A2.528 2.528 0 0 1 0 8.834a2.528 2.528 0 0 1 2.522-2.521h6.312zM18.956 8.834a2.528 2.528 0 0 1 2.522-2.521A2.528 2.528 0 0 1 24 8.834a2.528 2.528 0 0 1-2.522 2.521h-2.522V8.834zM17.688 8.834a2.528 2.528 0 0 1-2.523 2.521 2.527 2.527 0 0 1-2.52-2.521V2.522A2.527 2.527 0 0 1 15.165 0a2.528 2.528 0 0 1 2.523 2.522v6.312zM15.165 18.956a2.528 2.528 0 0 1 2.523 2.522A2.528 2.528 0 0 1 15.165 24a2.527 2.527 0 0 1-2.52-2.522v-2.522h2.52zM15.165 17.688a2.527 2.527 0 0 1-2.52-2.523 2.526 2.526 0 0 1 2.52-2.52h6.313A2.528 2.528 0 0 1 24 15.165a2.528 2.528 0 0 1-2.522 2.523h-6.313z"/></svg>',
        zendesk: '<svg viewBox="0 0 24 24" width="16" height="16" fill="#fff"><path d="M22.903.842H9.748l13.155 18.486V.842zM1.097 23.158h13.155L1.097 4.672v18.486zM9.748.842L1.097 14.4h8.651V.842zM14.252 23.158l8.651-13.558h-8.651v13.558z"/></svg>',
        gchat: '<svg viewBox="0 0 24 24" width="16" height="16" fill="#fff"><path d="M11.856 0C5.312 0 0 4.97 0 11.101c0 3.24 1.47 6.128 3.768 8.076l-.408 3.893a.96.96 0 0 0 1.344.984l4.14-1.776c.984.288 2.028.444 3.12.444 6.544 0 11.856-4.97 11.856-11.101V10.86C23.628 4.828 18.4 0 11.856 0zm5.184 8.352l-3.6 5.256a1.2 1.2 0 0 1-1.764.264l-2.64-2.112a.48.48 0 0 0-.6.012l-3.24 2.676a.36.36 0 0 1-.528-.468l3.6-5.256a1.2 1.2 0 0 1 1.764-.264l2.64 2.112a.48.48 0 0 0 .6-.012l3.24-2.676a.36.36 0 0 1 .528.468z"/></svg>',
      };
      return svgs[s] || "??";
    },

    sourceColor(s) {
      return (
        { slack: "#7c3aed", zendesk: "#16a34a", gchat: "#2563eb" }[s] || "#555"
      );
    },

    sourceName(s) {
      return (
        { slack: "Slack", zendesk: "Zendesk", gchat: "Google Chat" }[s] || s
      );
    },

    // ---- Status helpers ----

    statusLabel(status) {
      return (
        {
          pending: "Pending",
          running: "Running",
          setup: "Setup",
          pr_created: "PR Created",
          resolved: "Resolved",
          failed: "Failed",
          awaiting_input: "Awaiting Input",
          processing: "Processing",
          needs_human: "Needs Human",
        }[status] || status
      );
    },

    // ---- Activity for detail header ----

    activityForJob(job) {
      if (!job) return { type: "pending", text: "No job selected" };

      if (job.status === "failed" || job.runStatus === "failed") {
        return {
          type: "failed",
          text: job.errorMessage || "Failed — unknown error",
        };
      }

      if (job.runStatus === "pr_created" && job.prUrl) {
        return {
          type: "completed",
          html: `PR created: <a href="${this.esc(job.prUrl)}" target="_blank">#${job.prNumber || "link"}</a>${job.targetRepo ? ` on <strong>${this.esc(job.targetRepo)}</strong>` : ""}`,
        };
      }

      if (job.runStatus === "resolved") {
        return { type: "resolved", text: "Resolved — no PR needed" };
      }

      if (
        job.sessionStatus === "running" ||
        job.sessionStatus === "provisioning" ||
        job.sessionStatus === "setup"
      ) {
        return { type: "running", text: "Agent is executing..." };
      }

      if (job.sessionStatus === "awaiting_input") {
        return { type: "running", text: "Agent is awaiting input" };
      }

      if (job.status === "running" || job.status === "setup") {
        return { type: "running", text: "Pipeline running..." };
      }

      return { type: "pending", text: "Queued" };
    },

    // ---- Log content ----

    getLogContent() {
      if (!this.detail) return "";
      const session = this.detail.sessions?.[0];
      const run = this.detail.runs?.[0];

      if (this.logTab === "prompt") {
        return session?.prompt || "(no prompt captured)";
      }

      if (this.logTab === "result") {
        if (run) {
          const parts = [];
          if (run.status)
            parts.push(`Status: ${run.status}`);
          // Show agent response for resolved/needs_input outcomes
          const agentResponse = session?.result?.response;
          const agentQuestion = session?.result?.question;
          const agentClassification = session?.result?.classification;
          if (agentClassification)
            parts.push(`Classification: ${agentClassification}`);
          if (agentResponse)
            parts.push(`\nResponse:\n${agentResponse}`);
          if (agentQuestion)
            parts.push(`\nQuestion for user:\n${agentQuestion}`);
          if (run.branchName)
            parts.push(`Branch: ${run.branchName}`);
          if (run.prUrl)
            parts.push(`PR: ${run.prUrl}`);
          if (run.targetRepo)
            parts.push(`Repo: ${run.targetRepo}`);
          if (run.durationSeconds && Number(run.durationSeconds) > 0)
            parts.push(`Duration: ${this.formatDuration(run.durationSeconds)}`);
          if (run.stagesCompleted?.length)
            parts.push(
              `Stages completed: ${run.stagesCompleted.join(", ")}`,
            );
          if (run.failedStage)
            parts.push(`Failed stage: ${run.failedStage}`);
          if (run.errorMessage)
            parts.push(`Error: ${run.errorMessage}`);
          if (run.filesChanged?.length)
            parts.push(
              `Files changed (${run.filesChanged.length}):\n  ${run.filesChanged.join("\n  ")}`,
            );
          if (run.diff) parts.push(`\n--- Diff ---\n${run.diff}`);
          return parts.join("\n") || "(no run data)";
        }
        if (session?.result) {
          return JSON.stringify(session.result, null, 2);
        }
        return "(no result yet — agent is still running)";
      }

      if (this.logTab === "error") {
        const errors = [];
        if (run?.errorMessage) errors.push(`[agent_run] ${run.errorMessage}`);
        if (session?.error) errors.push(`[session] ${session.error}`);
        return errors.join("\n\n") || "(no errors)";
      }

      return "";
    },

    // ---- Formatting ----

    timeAgo(date) {
      if (!date) return "";
      const seconds = Math.floor(
        (Date.now() - new Date(date).getTime()) / 1000,
      );
      if (seconds < 60) return "just now";
      const minutes = Math.floor(seconds / 60);
      if (minutes < 60) return `${minutes}m ago`;
      const hours = Math.floor(minutes / 60);
      if (hours < 24) return `${hours}h ago`;
      const days = Math.floor(hours / 24);
      return `${days}d ago`;
    },

    formatDuration(seconds) {
      if (!seconds) return "";
      const s = Number(seconds);
      if (s < 1) return `${Math.round(s * 1000)}ms`;
      if (s < 60) return `${s.toFixed(1)}s`;
      const m = Math.floor(s / 60);
      const rem = Math.round(s % 60);
      if (m < 60) return `${m}m ${rem}s`;
      const h = Math.floor(m / 60);
      return `${h}h ${m % 60}m`;
    },

    fmtMs(ms) {
      if (!ms && ms !== 0) return "";
      const val = Number(ms);
      if (val < 1000) return `${Math.round(val)}ms`;
      return this.formatDuration(val / 1000);
    },

    stageDuration(stageName) {
      const info = this.stageProgress[stageName];
      if (!info?.durationMs) return "";
      return this.fmtMs(info.durationMs);
    },

    jobDuration(job) {
      if (!job) return "";
      if (job.durationSeconds && Number(job.durationSeconds) > 0) {
        return this.formatDuration(Number(job.durationSeconds));
      }
      if (job.startedAt && job.completedAt) {
        const ms = new Date(job.completedAt).getTime() - new Date(job.startedAt).getTime();
        if (ms > 0) return this.fmtMs(ms);
      }
      return "";
    },

    formatDate(date) {
      if (!date) return "-";
      return new Date(date).toLocaleString();
    },

    esc(str) {
      if (!str) return "";
      return str
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
    },

    // ---- Pagination ----

    get totalPages() {
      return Math.max(1, Math.ceil(this.totalCount / this.pageSize));
    },

    async goToPage(p) {
      if (p < 1 || p > this.totalPages) return;
      this.page = p;
      await this.loadJobs();
    },

    destroy() {
      if (this.pollTimer) clearInterval(this.pollTimer);
      this.stopDetailPoll();
      this.stopStream();
      this._cancelStageReveal();
    },
  }));
});
