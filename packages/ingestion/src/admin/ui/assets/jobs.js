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

    stats: { total: 0, running: 0, completed: 0, failed: 0 },

    async init() {
      await this.loadJobs();
      this.pollTimer = setInterval(() => this.loadJobs(true), 3000);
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

    async selectJob(ticketId) {
      if (this.selectedId === ticketId) {
        // Deselect
        this.selectedId = null;
        this.detail = null;
        this.stopDetailPoll();
        return;
      }
      this.selectedId = ticketId;
      await this.loadDetail(ticketId);
      this.startDetailPoll(ticketId);
    },

    async loadDetail(ticketId, silent = false) {
      if (!silent) this.detailLoading = true;
      this.detailError = null;
      try {
        const res = await fetch(`/api/admin/jobs/${ticketId}/detail`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        this.detail = await res.json();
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

    // Current selected job from list
    get selectedJob() {
      if (!this.selectedId) return null;
      return this.jobs.find((j) => j.ticketId === this.selectedId) || null;
    },

    // ---- Pipeline stages ----

    allStages: [
      "triage",
      "repo_resolver",
      "environment_setup",
      "context_assembly",
      "agent_launch",
      "execution",
      "result",
    ],

    preStages: [
      "triage",
      "repo_resolver",
      "environment_setup",
      "context_assembly",
      "agent_launch",
    ],

    stageLabel(s) {
      return (
        {
          triage: "Triage",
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
          triage: "Classify ticket as bug, feature, config, or unknown",
          repo_resolver: "Identify the target repository",
          environment_setup: "Clone repo and provision environment",
          context_assembly: "Read README, CLAUDE.md, file structure",
          agent_launch: "Prepare prompt and resolve credentials",
          execution: "Coding agent writes the fix / feature",
          result: "Create pull request and notify",
        }[s] || ""
      );
    },

    /**
     * Determine stage state for a job.
     *
     * Key insight: agent_sessions are only created AFTER all 5 pre-stages complete.
     * If a session exists, all pre-stages are implicitly completed.
     * agent_runs are only created after the entire pipeline finishes.
     */
    stageState(job, stageName) {
      const hasSession = !!job.sessionId || !!job.sessionStatus;
      const hasRun = !!job.runStatus;
      const completed = job.stagesCompleted || [];

      // --- Terminal states (run exists) ---
      if (hasRun) {
        const terminalSuccess =
          job.runStatus === "pr_created" || job.runStatus === "resolved";
        const terminalFail = job.runStatus === "failed";

        // Pre-stages: if run exists, all pre-stages were completed
        if (this.preStages.includes(stageName)) {
          // Check if this specific stage failed (from stagesCompleted data)
          if (job.failedStage === stageName) return "failed";
          // If run exists AND stagesCompleted has data, use it
          if (completed.length > 0 && !completed.includes(stageName))
            return "failed";
          return "completed";
        }

        // Execution stage
        if (stageName === "execution") {
          if (terminalSuccess) return "completed";
          if (terminalFail) {
            // Check if failure was in a pre-stage
            if (
              job.failedStage &&
              this.preStages.includes(job.failedStage)
            )
              return "pending";
            return "failed";
          }
          return "completed";
        }

        // Result stage
        if (stageName === "result") {
          if (terminalSuccess) return "completed";
          if (terminalFail) {
            // Only failed at result if execution completed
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

      // --- Active states (session exists, no run yet) ---
      if (hasSession) {
        // All pre-stages completed (session creation = pre-stages done)
        if (this.preStages.includes(stageName)) {
          return "completed";
        }

        // Execution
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

        // Result
        if (stageName === "result") {
          if (job.sessionStatus === "completed") return "active";
          return "pending";
        }
      }

      // --- No session, no run: ticket is queued or pre-stages running ---
      // Use stagesCompleted from run data if available
      if (completed.length > 0) {
        if (this.preStages.includes(stageName)) {
          if (completed.includes(stageName)) return "completed";
          if (job.failedStage === stageName) return "failed";
          // Next stage after last completed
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

      // Truly pending — no data at all
      if (
        job.status === "running" ||
        job.status === "setup"
      ) {
        // First stage is active
        if (stageName === "triage") return "active";
        return "pending";
      }
      return "pending";
    },

    // ---- Stage values for detail panel ----

    stageValue(stageName) {
      if (!this.detail) return null;
      const ticket = this.detail.ticket;
      const run = this.detail.runs?.[0];
      const session = this.detail.sessions?.[0];

      switch (stageName) {
        case "triage":
          if (ticket?.classification) {
            return {
              label: "Classification",
              value: ticket.classification,
              extra: ticket.classificationConfidence
                ? `${(Number(ticket.classificationConfidence) * 100).toFixed(0)}% confidence`
                : null,
            };
          }
          return null;

        case "repo_resolver":
          if (run?.targetRepo) {
            return { label: "Target Repo", value: run.targetRepo, mono: true };
          }
          // Check session result for targetRepos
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

    // ---- Source helpers ----

    sourceIcon(s) {
      return { slack: "SL", zendesk: "ZD", gchat: "GC" }[s] || "??";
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
          if (run.branchName)
            parts.push(`Branch: ${run.branchName}`);
          if (run.prUrl)
            parts.push(`PR: ${run.prUrl}`);
          if (run.targetRepo)
            parts.push(`Repo: ${run.targetRepo}`);
          if (run.durationSeconds)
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
        // Fall back to session result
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
      const s = Math.round(Number(seconds));
      if (s < 60) return `${s}s`;
      const m = Math.floor(s / 60);
      const rem = s % 60;
      if (m < 60) return `${m}m ${rem}s`;
      const h = Math.floor(m / 60);
      return `${h}h ${m % 60}m`;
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
    },
  }));
});
