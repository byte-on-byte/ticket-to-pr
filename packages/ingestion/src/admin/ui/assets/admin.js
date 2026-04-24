/* global Alpine */

document.addEventListener("alpine:init", () => {
  Alpine.data("adminDashboard", () => ({
    integrations: [],
    loading: true,
    error: null,
    expandedId: null,
    setupMessage: null,
    activeCodingAgent: null,
    activeTab: "github",
    serviceBaseUrl: window.location.origin,
    setupProgress: null,
    featureFlags: {
      phase1RuntimeV2: false,
      codexOnlyOnboardingV1: false,
    },
    runtimeCatalog: {
      runtimeFamily: "codex",
      skills: [],
      mcpServers: [],
    },
    runtimeProfiles: [],
    runtimeProfileForm: {
      id: null,
      profileKey: "default",
      description: "",
      model: "",
      skillBundles: [],
      mcpServers: [],
      isDefault: true,
    },
    skillCatalogSearch: "",
    mcpCatalogSearch: "",
    runtimeMcpRegistryResults: [],
    runtimeMcpRegistryLoading: false,
    runtimeSkillForm: {
      slug: "",
      displayName: "",
      description: "",
      instructions: "",
    },
    runtimeMcpForm: {
      sourceType: "custom",
      presetSlug: "openaiDeveloperDocs",
      slug: "",
      displayName: "",
      description: "",
      transport: "http",
      url: "",
      command: "",
      args: "",
      advancedJson: "",
    },

    setTab(tab) {
      this.activeTab = tab;
    },

    toggleTheme() {
      const html = document.documentElement;
      const current = html.getAttribute("data-theme") || "dark";
      const next = current === "light" ? "dark" : "light";
      html.setAttribute("data-theme", next);
      localStorage.setItem("theme", next);
    },

    get githubIntegration() {
      return this.integrations.find((i) => i.id === "github") || null;
    },

    get phase1RuntimeV2() {
      return !!this.featureFlags.phase1RuntimeV2;
    },

    get codexOnlyOnboardingV1() {
      return !!this.featureFlags.codexOnlyOnboardingV1;
    },

    get defaultRuntimeProfile() {
      return this.runtimeProfiles.find((profile) => profile.isDefault) || null;
    },

    get installedRuntimeSkills() {
      return this.runtimeCatalog.skills.filter(
        (entry) => !entry.installState || entry.installState === "installed",
      );
    },

    get installedRuntimeMcpServers() {
      return this.runtimeCatalog.mcpServers.filter(
        (entry) => !entry.installState || entry.installState === "installed",
      );
    },

    get availableOpenAiSkills() {
      return this.runtimeCatalog.skills.filter(
        (entry) => entry.source === "openai_curated" && entry.installState === "available",
      );
    },

    get filteredOpenAiSkills() {
      const query = (this.skillCatalogSearch || "").trim().toLowerCase();
      if (!query) {
        return this.availableOpenAiSkills;
      }
      return this.availableOpenAiSkills.filter((entry) => {
        const haystack = [
          entry.slug,
          entry.name,
          entry.description || "",
        ].join(" ").toLowerCase();
        return haystack.includes(query);
      });
    },

    async searchRuntimeCapabilities() {
      const query = (this.mcpCatalogSearch || "").trim();
      if (query.length < 2) {
        this.runtimeMcpRegistryResults = [];
        this.runtimeMcpRegistryLoading = false;
        return;
      }

      const searchId = (this._runtimeCapabilitySearchId || 0) + 1;
      this._runtimeCapabilitySearchId = searchId;
      this.runtimeMcpRegistryLoading = true;

      try {
        const response = await fetch(`/api/admin/runtime/mcp/search?query=${encodeURIComponent(query)}`);
        const data = response.ok ? await response.json() : [];
        if (this._runtimeCapabilitySearchId === searchId) {
          this.runtimeMcpRegistryResults = Array.isArray(data) ? data : [];
        }
      } catch {
        if (this._runtimeCapabilitySearchId === searchId) {
          this.runtimeMcpRegistryResults = [];
        }
      } finally {
        if (this._runtimeCapabilitySearchId === searchId) {
          this.runtimeMcpRegistryLoading = false;
        }
      }
    },

    get webhookIntegrations() {
      return this.integrations.filter(
        (i) => (i.manifest.category === "source" || !i.manifest.category) && i.id !== "github"
      );
    },

    get codingAgentIntegrations() {
      return this.integrations.filter(
        (i) => i.manifest.category === "coding_agent" && (!this.codexOnlyOnboardingV1 || i.id === "codex")
      );
    },

    _healthPollTimer: null,

    async init() {
      // Check URL params for tab navigation (e.g. from Jobs page links)
      const params = new URLSearchParams(window.location.search);
      const tabParam = params.get("tab");
      if (tabParam === "sessions") {
        window.location.replace("/admin/jobs/");
        return;
      }
      if (tabParam && ["github", "webhooks", "agents", "environments"].includes(tabParam)) {
        this.activeTab = tabParam;
      }

      // Check URL params for setup status
      const setup = params.get("setup");
      const status = params.get("status");
      const setupMessageText = params.get("message");
      if (setup && status) {
        // GitHub app_created is handled by the githubSetup component (step 3)
        if (setup === "github" && status === "app_created") {
          // Don't clear params here — githubSetup reads them in its init()
          this.expandedId = "github"; // Auto-open the GitHub setup modal
        } else {
          this.setupMessage = {
            type: status === "success" ? "success" : "error",
            text:
              setupMessageText ||
              (status === "success"
                ? `${setup} connected successfully!`
                : `${setup} setup failed. Please try again.`),
          };
          window.history.replaceState({}, "", "/admin/");
        }
        this.$nextTick(() => this.loadSetupProgress());
      }

      // Fetch the service base URL from server config (uses SERVICE_BASE_URL env)
      try {
        const cfgRes = await fetch("/api/admin/config");
        if (cfgRes.ok) {
          const cfg = await cfgRes.json();
          if (cfg.serviceBaseUrl) this.serviceBaseUrl = cfg.serviceBaseUrl;
          this.featureFlags = {
            phase1RuntimeV2:
              !!cfg.featureFlags?.phase1RuntimeV2 || !!cfg.enablePhase1RuntimeV2,
            codexOnlyOnboardingV1:
              !!cfg.featureFlags?.codexOnlyOnboardingV1 || !!cfg.enableCodexOnlyOnboardingV1,
          };
        }
      } catch { /* fall back to window.location.origin */ }

      await this.loadIntegrations();
      await this.loadRuntimeAdminData();
      await this.loadActiveCodingAgent();
      await this.loadSetupProgress();

      // Periodically re-check integration statuses (every 30s)
      this._healthPollTimer = setInterval(() => this.pollStatuses(), 30000);
    },

    async pollStatuses() {
      try {
        const response = await fetch("/api/admin/integrations");
        if (!response.ok) return;
        const freshData = await response.json();
        // Merge status updates without resetting UI state (expandedId, etc.)
        for (const fresh of freshData) {
          const idx = this.integrations.findIndex((i) => i.id === fresh.id);
          if (idx !== -1) {
            this.integrations[idx].status = fresh.status;
          }
        }
      } catch {
        // Silently ignore polling errors
      }
    },

    destroy() {
      if (this._healthPollTimer) clearInterval(this._healthPollTimer);
    },

    async loadIntegrations() {
      this.loading = true;
      this.error = null;
      try {
        const response = await fetch("/api/admin/integrations");
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        this.integrations = await response.json();
        // Also refresh setup progress since integration status may have changed
        this.loadSetupProgress();
        // Auto-run health checks for "configured" integrations so they
        // transition to "connected" without manual intervention.
        for (const integration of this.integrations) {
          if (integration.status === "configured") {
            this.runHealthCheck(integration.id);
          }
        }
      } catch (err) {
        this.error = `Failed to load integrations: ${err.message}`;
      } finally {
        this.loading = false;
      }
    },

    async loadActiveCodingAgent() {
      try {
        const response = await fetch("/api/admin/coding-agent");
        if (response.ok) {
          const data = await response.json();
          this.activeCodingAgent = data.activeCodingAgent;
        }
      } catch {
        // Silently ignore
      }
    },

    async loadRuntimeAdminData() {
      if (!this.phase1RuntimeV2) {
        return;
      }

      await Promise.all([
        this.loadRuntimeCatalog(),
        this.loadRuntimeProfiles(),
      ]);
    },

    async loadRuntimeCatalog() {
      try {
        const response = await fetch("/api/admin/runtime/catalog");
        if (response.ok) {
          this.runtimeCatalog = await response.json();
        }
      } catch {
        // Silently ignore
      }
    },

    async loadRuntimeProfiles() {
      try {
        const response = await fetch("/api/admin/runtime/profiles");
        if (!response.ok) return;
        this.runtimeProfiles = await response.json();
        if (!this.runtimeProfileForm || !this.runtimeProfileForm.id) {
          this.selectRuntimeProfile(this.runtimeProfiles[0] || null);
        }
      } catch {
        // Silently ignore
      }
    },

    selectRuntimeProfile(profile) {
      if (!profile) {
        this.runtimeProfileForm = {
          id: null,
          profileKey: "default",
          description: "",
          model: "",
          skillBundles: [],
          mcpServers: [],
          isDefault: true,
        };
        return;
      }

      this.runtimeProfileForm = {
        id: profile.id,
        profileKey: profile.profileKey || "",
        description: profile.description || "",
        model: profile.content?.model || "",
        skillBundles: [...(profile.content?.skillBundles || [])],
        mcpServers: [...(profile.content?.mcpServers || [])],
        isDefault: !!profile.isDefault,
      };
    },

    runtimeProfileBundleSelected(field, slug) {
      return Array.isArray(this.runtimeProfileForm?.[field]) && this.runtimeProfileForm[field].includes(slug);
    },

    toggleRuntimeProfileBundle(field, slug) {
      if (!Array.isArray(this.runtimeProfileForm?.[field])) {
        this.runtimeProfileForm[field] = [];
      }
      if (this.runtimeProfileForm[field].includes(slug)) {
        this.runtimeProfileForm[field] = this.runtimeProfileForm[field].filter((value) => value !== slug);
        return;
      }
      this.runtimeProfileForm[field] = [...this.runtimeProfileForm[field], slug].sort();
    },

    runtimeBundleSourceLabel(entry) {
      if (!entry) return "";
      if (entry.source === "openai_curated") return "OpenAI";
      if (entry.source === "openai_preset") return "Preset";
      if (entry.source === "mcp_registry") return "Registry";
      if (entry.source === "custom") return "Custom";
      if (entry.source === "configured_home") return "Configured Home";
      return "Managed";
    },

    async installOpenAiSkill(skillSlug) {
      try {
        this.error = null;
        const response = await fetch("/api/admin/runtime/bundles/install", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            kind: "skill",
            sourceType: "openai_curated",
            sourceRef: skillSlug,
          }),
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
        await this.loadRuntimeCatalog();
        this.setupMessage = {
          type: "success",
          text: `${skillSlug} is now available in this Codex runtime.`,
        };
      } catch (err) {
        this.error = `Failed to add OpenAI skill: ${err.message}`;
      }
    },

    async saveCustomSkill() {
      const slug = this.runtimeSkillForm.slug.trim();
      const description = this.runtimeSkillForm.description.trim();
      const instructions = this.runtimeSkillForm.instructions.trim();
      if (!slug || !description || !instructions) {
        this.error = "Custom skills need a slug, description, and instructions.";
        return;
      }

      try {
        this.error = null;
        const response = await fetch("/api/admin/runtime/skills/create", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            slug,
            displayName: this.runtimeSkillForm.displayName.trim() || undefined,
            description,
            instructions,
          }),
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
        await this.loadRuntimeCatalog();
        this.runtimeSkillForm = {
          slug: "",
          displayName: "",
          description: "",
          instructions: "",
        };
        this.setupMessage = {
          type: "success",
          text: `${data.name || data.slug} created successfully.`,
        };
      } catch (err) {
        this.error = `Failed to create custom skill: ${err.message}`;
      }
    },

    async installRegistryMcpServer(entry) {
      const definition = entry?.metadata?.definition;
      if (!definition) {
        this.error = "This MCP registry entry does not expose an installable config yet.";
        return;
      }

      try {
        this.error = null;
        const response = await fetch("/api/admin/runtime/mcp/install", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            sourceType: "custom",
            definition,
          }),
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
        await this.loadRuntimeCatalog();
        if ((this.mcpCatalogSearch || "").trim().length >= 2) {
          await this.searchRuntimeCapabilities();
        }
        this.setupMessage = {
          type: "success",
          text: `${data.name || data.slug} is now available in this Codex runtime.`,
        };
      } catch (err) {
        this.error = `Failed to add MCP server: ${err.message}`;
      }
    },

    async saveCustomMcpServer() {
      const slug = this.runtimeMcpForm.slug.trim();
      const displayName = this.runtimeMcpForm.displayName.trim();
      if (!slug || !displayName) {
        this.error = "Custom MCP servers need both a slug and a display name.";
        return;
      }

      if (this.runtimeMcpForm.transport === "http" && !this.runtimeMcpForm.url.trim()) {
        this.error = "HTTP MCP servers need a server URL.";
        return;
      }

      if (this.runtimeMcpForm.transport === "stdio" && !this.runtimeMcpForm.command.trim()) {
        this.error = "stdio MCP servers need a command.";
        return;
      }

      let advancedConfig = {};
      if (this.runtimeMcpForm.advancedJson.trim()) {
        try {
          advancedConfig = JSON.parse(this.runtimeMcpForm.advancedJson);
        } catch (err) {
          this.error = `Advanced MCP config must be valid JSON: ${err.message}`;
          return;
        }
      }

      const args = this.runtimeMcpForm.args
        .split(",")
        .map((value) => value.trim())
        .filter(Boolean);
      const baseConfig = this.runtimeMcpForm.transport === "http"
        ? { url: this.runtimeMcpForm.url.trim() }
        : {
            command: this.runtimeMcpForm.command.trim(),
            ...(args.length ? { args } : {}),
          };

      try {
        this.error = null;
        const response = await fetch("/api/admin/runtime/mcp/install", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            sourceType: "custom",
            definition: {
              slug,
              displayName,
              description: this.runtimeMcpForm.description.trim() || undefined,
              transport: this.runtimeMcpForm.transport,
              config: {
                ...baseConfig,
                ...advancedConfig,
              },
            },
          }),
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
        await this.loadRuntimeCatalog();
        this.runtimeMcpForm = {
          sourceType: "custom",
          presetSlug: "openaiDeveloperDocs",
          slug: "",
          displayName: "",
          description: "",
          transport: "http",
          url: "",
          command: "",
          args: "",
          advancedJson: "",
        };
        this.setupMessage = {
          type: "success",
          text: `${data.name || data.slug} imported successfully.`,
        };
      } catch (err) {
        this.error = `Failed to save MCP server: ${err.message}`;
      }
    },

    async saveRuntimeProfile() {
      if (!this.runtimeProfileForm || !this.runtimeProfileForm.profileKey) {
        return;
      }

      const payload = {
        profileKey: this.runtimeProfileForm.profileKey.trim(),
        description: this.runtimeProfileForm.description,
        isDefault: this.runtimeProfileForm.isDefault,
        content: {
          model: this.runtimeProfileForm.model.trim() || undefined,
          skillBundles: [...this.runtimeProfileForm.skillBundles],
          mcpServers: [...this.runtimeProfileForm.mcpServers],
        },
      };

      const url = this.runtimeProfileForm.id
        ? `/api/admin/runtime/profiles/${this.runtimeProfileForm.id}`
        : "/api/admin/runtime/profiles";
      const method = this.runtimeProfileForm.id ? "PUT" : "POST";

      try {
        this.error = null;
        const response = await fetch(url, {
          method,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
        await this.loadRuntimeProfiles();
        this.selectRuntimeProfile(data);
        await this.loadSetupProgress();
      } catch (err) {
        this.error = `Failed to save runtime profile: ${err.message}`;
      }
    },

    get setupIncomplete() {
      return this.setupProgress && this.setupProgress.completed < this.setupProgress.total;
    },

    async loadSetupProgress() {
      try {
        const response = await fetch("/api/admin/setup-progress");
        if (response.ok) {
          this.setupProgress = await response.json();
        }
      } catch {
        // Silently ignore
      }
    },

    async setActiveCodingAgent(id) {
      try {
        const response = await fetch("/api/admin/coding-agent", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ agentId: id }),
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
        this.activeCodingAgent = id;
        this.setupMessage = {
          type: "success",
          text: `${id} set as active coding agent`,
        };
      } catch (err) {
        this.error = `Failed to set active agent: ${err.message}`;
      }
    },

    toggleExpand(id) {
      this.expandedId = this.expandedId === id ? null : id;
    },

    statusLabel(status) {
      const labels = {
        not_configured: "Not Configured",
        configured: "Configured",
        connected: "Connected",
        disconnected: "Disconnected",
        error: "Error",
      };
      return labels[status] || status;
    },

    iconForIntegration(id) {
      const svgs = {
        github: '<svg viewBox="0 0 24 24" width="22" height="22" fill="#e4e6eb"><path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12"/></svg>',
        zendesk: '<svg viewBox="0 0 24 24" width="22" height="22" fill="#fff"><path d="M22.903.842H9.748l13.155 18.486V.842zM1.097 23.158h13.155L1.097 4.672v18.486zM9.748.842L1.097 14.4h8.651V.842zM14.252 23.158l8.651-13.558h-8.651v13.558z"/></svg>',
        gchat: '<svg viewBox="0 0 24 24" width="22" height="22" fill="#fff"><path d="M11.856 0C5.312 0 0 4.97 0 11.101c0 3.24 1.47 6.128 3.768 8.076l-.408 3.893a.96.96 0 0 0 1.344.984l4.14-1.776c.984.288 2.028.444 3.12.444 6.544 0 11.856-4.97 11.856-11.101V10.86C23.628 4.828 18.4 0 11.856 0zm5.184 8.352l-3.6 5.256a1.2 1.2 0 0 1-1.764.264l-2.64-2.112a.48.48 0 0 0-.6.012l-3.24 2.676a.36.36 0 0 1-.528-.468l3.6-5.256a1.2 1.2 0 0 1 1.764-.264l2.64 2.112a.48.48 0 0 0 .6-.012l3.24-2.676a.36.36 0 0 1 .528.468z"/></svg>',
        slack: '<svg viewBox="0 0 24 24" width="22" height="22" fill="#fff"><path d="M5.042 15.165a2.528 2.528 0 0 1-2.52 2.523A2.528 2.528 0 0 1 0 15.165a2.527 2.527 0 0 1 2.522-2.52h2.52v2.52zM6.313 15.165a2.527 2.527 0 0 1 2.521-2.52 2.527 2.527 0 0 1 2.521 2.52v6.313A2.528 2.528 0 0 1 8.834 24a2.528 2.528 0 0 1-2.521-2.522v-6.313zM8.834 5.042a2.528 2.528 0 0 1-2.521-2.52A2.528 2.528 0 0 1 8.834 0a2.528 2.528 0 0 1 2.521 2.522v2.52H8.834zM8.834 6.313a2.528 2.528 0 0 1 2.521 2.521 2.528 2.528 0 0 1-2.521 2.521H2.522A2.528 2.528 0 0 1 0 8.834a2.528 2.528 0 0 1 2.522-2.521h6.312zM18.956 8.834a2.528 2.528 0 0 1 2.522-2.521A2.528 2.528 0 0 1 24 8.834a2.528 2.528 0 0 1-2.522 2.521h-2.522V8.834zM17.688 8.834a2.528 2.528 0 0 1-2.523 2.521 2.527 2.527 0 0 1-2.52-2.521V2.522A2.527 2.527 0 0 1 15.165 0a2.528 2.528 0 0 1 2.523 2.522v6.312zM15.165 18.956a2.528 2.528 0 0 1 2.523 2.522A2.528 2.528 0 0 1 15.165 24a2.527 2.527 0 0 1-2.52-2.522v-2.522h2.52zM15.165 17.688a2.527 2.527 0 0 1-2.52-2.523 2.526 2.526 0 0 1 2.52-2.52h6.313A2.528 2.528 0 0 1 24 15.165a2.528 2.528 0 0 1-2.522 2.523h-6.313z"/></svg>',
        codex: '<svg viewBox="0 0 24 24" width="22" height="22" fill="#fff"><path d="M22.282 9.821a5.985 5.985 0 0 0-.516-4.91 6.046 6.046 0 0 0-6.51-2.9A6.065 6.065 0 0 0 4.981 4.18a5.985 5.985 0 0 0-3.998 2.9 6.046 6.046 0 0 0 .743 7.097 5.98 5.98 0 0 0 .51 4.911 6.051 6.051 0 0 0 6.515 2.9A5.985 5.985 0 0 0 13.26 24a6.056 6.056 0 0 0 5.772-4.206 5.99 5.99 0 0 0 3.997-2.9 6.056 6.056 0 0 0-.747-7.073zM13.26 22.43a4.476 4.476 0 0 1-2.876-1.04l.141-.081 4.779-2.758a.795.795 0 0 0 .392-.681v-6.737l2.02 1.168a.071.071 0 0 1 .038.052v5.583a4.504 4.504 0 0 1-4.494 4.494zM3.6 18.304a4.47 4.47 0 0 1-.535-3.014l.142.085 4.783 2.759a.771.771 0 0 0 .78 0l5.843-3.369v2.332a.08.08 0 0 1-.033.062L9.74 19.95a4.5 4.5 0 0 1-6.14-1.646zM2.34 7.896a4.485 4.485 0 0 1 2.366-1.973V11.6a.766.766 0 0 0 .388.676l5.815 3.355-2.02 1.168a.076.076 0 0 1-.071 0l-4.83-2.786A4.504 4.504 0 0 1 2.34 7.872zm16.597 3.855l-5.833-3.387L15.119 7.2a.076.076 0 0 1 .071 0l4.83 2.791a4.494 4.494 0 0 1-.676 8.105v-5.678a.79.79 0 0 0-.407-.667zm2.01-3.023l-.141-.085-4.774-2.782a.776.776 0 0 0-.785 0L9.409 9.23V6.897a.066.066 0 0 1 .028-.061l4.83-2.787a4.5 4.5 0 0 1 6.68 4.66zm-12.64 4.135l-2.02-1.164a.08.08 0 0 1-.038-.057V6.075a4.5 4.5 0 0 1 7.375-3.453l-.142.08L8.704 5.46a.795.795 0 0 0-.393.681zm1.097-2.365l2.602-1.5 2.607 1.5v2.999l-2.597 1.5-2.607-1.5z"/></svg>',
        claude_code: '<svg viewBox="0 0 24 24" width="22" height="22" fill="#fff"><path d="M4.709 15.955l4.397-2.85-.93-1.56-3.467 2.248V8.397l3.468 2.248.929-1.56-4.397-2.85V2.397h7.582v1.83h-5.752v2.14l3.975 2.578-3.975 2.578v2.14h5.752v1.83H4.709v-3.538zm14.582 3.538h-7.582v-1.83h5.752v-2.14l-3.975-2.578 3.975-2.578v-2.14h-5.752V6.397h7.582v3.838l-4.397 2.85.93 1.56 3.467-2.248v5.396l-3.468-2.248-.929 1.56 4.397 2.85v3.538z"/></svg>',
        opencode: '<svg viewBox="0 0 24 24" width="22" height="22" fill="#fff"><path d="M9.4 16.6L4.8 12l4.6-4.6L8 6l-6 6 6 6 1.4-1.4zm5.2 0l4.6-4.6-4.6-4.6L16 6l6 6-6 6-1.4-1.4z"/></svg>',
      };
      return svgs[id] || "??";
    },

    iconBgForIntegration(id) {
      const bgs = {
        github: "background: #24292f",
        zendesk: "background: #03363D",
        gchat: "background: #00AC47",
        slack: "background: #4A154B",
        codex: "background: #0D0D0D",
        claude_code: "background: #D97757",
        opencode: "background: #3178C6",
      };
      return bgs[id] || "";
    },

    async runHealthCheck(id) {
      try {
        const response = await fetch(`/api/admin/integrations/${id}/health`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({}),
        });
        const result = await response.json();
        // Update integration in-place
        const idx = this.integrations.findIndex((i) => i.id === id);
        if (idx !== -1) {
          this.integrations[idx].lastHealthCheck = result;
          this.integrations[idx].status = result.healthy
            ? "connected"
            : "error";
        }
        await this.loadSetupProgress();
      } catch (err) {
        this.error = `Health check failed: ${err.message}`;
      }
    },

    async disconnect(id) {
      const isGitHub = id === "github";
      const message = isGitHub
        ? "Disconnect GitHub? The tenant will be deactivated but credentials are preserved so you can reconnect later."
        : `Disconnect ${id}? This will remove stored credentials.`;
      if (!confirm(message)) {
        return;
      }
      try {
        const response = await fetch(`/api/admin/integrations/${id}/disconnect`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({}),
        });
        if (!response.ok) {
          const data = await response.json();
          throw new Error(data.error || `HTTP ${response.status}`);
        }
        // Immediately update local state so the UI reflects the disconnect
        const idx = this.integrations.findIndex((i) => i.id === id);
        if (idx !== -1) {
          this.integrations[idx].status = isGitHub ? "disconnected" : "not_configured";
          this.integrations[idx].lastHealthCheck = null;
        }
        if (this.activeCodingAgent === id) {
          this.activeCodingAgent = null;
        }
        // Re-fetch from server to confirm
        await this.loadIntegrations();
        await this.loadSetupProgress();
      } catch (err) {
        this.error = `Disconnect failed: ${err.message}`;
      }
    },

    async reconnect(id) {
      try {
        const response = await fetch(`/api/admin/integrations/${id}/reconnect`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({}),
        });
        if (!response.ok) {
          const data = await response.json();
          throw new Error(data.error || `HTTP ${response.status}`);
        }
        await this.loadIntegrations();
        await this.loadSetupProgress();
      } catch (err) {
        this.error = `Reconnect failed: ${err.message}`;
      }
    },
  }));

  Alpine.data("githubSetup", () => ({
    step: 1, // 1=account type, 2=waiting (redirect), 3=install, 4=done
    ownerType: "org", // "user" or "org"
    ownerName: "",
    appSlug: null,
    tenantId: null,
    loading: false,
    error: null,
    installPollTimer: null,
    installed: false,

    async init() {
      // Check if we were redirected back from GitHub with app_created status
      const params = new URLSearchParams(window.location.search);
      if (params.get("setup") === "github" && params.get("status") === "app_created") {
        this.appSlug = params.get("appSlug");
        this.tenantId = params.get("tenant");
        this.step = 3; // Jump to installation step
        window.history.replaceState({}, "", "/admin/");
        this.startInstallPoll();
        return;
      }

      // If integration is already configured (modal reopened), load current state
      await this.loadExistingState();
    },

    async loadExistingState() {
      try {
        const res = await fetch("/api/admin/integrations/github");
        if (!res.ok) return;
        const data = await res.json();
        if (data.status === "not_configured") return; // Stay on step 1

        // Query installation-status — omit tenantId to let the server resolve the default
        const statusRes = await fetch("/api/admin/integrations/github/installation-status");
        if (!statusRes.ok) {
          // Can't determine state — show done screen
          this.step = 4;
          this.installed = data.status === "connected";
          return;
        }

        const statusData = await statusRes.json();
        this.tenantId = statusData.tenantId || null;
        this.appSlug = statusData.appSlug || null;

        if (statusData.installed) {
          this.installed = true;
          this.step = 4;
        } else if (this.appSlug) {
          // App created but not yet installed — show install step
          this.step = 3;
          this.startInstallPoll();
        } else {
          // Configured but no appSlug — show done
          this.step = 4;
          this.installed = false;
        }
      } catch {
        // Ignore — stay on step 1
      }
    },

    async startManifestFlow() {
      this.loading = true;
      this.error = null;
      try {
        const response = await fetch(
          "/api/admin/integrations/github/manifest",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              ownerType: this.ownerType,
              ownerName: this.ownerType === "org" ? this.ownerName : undefined,
            }),
          },
        );
        if (!response.ok) {
          const data = await response.json();
          throw new Error(data.error || `HTTP ${response.status}`);
        }
        const data = await response.json();

        // Create a form and submit to GitHub
        const form = document.createElement("form");
        form.method = "POST";
        form.action = data.createUrl;

        const input = document.createElement("input");
        input.type = "hidden";
        input.name = "manifest";
        input.value = JSON.stringify(data.manifest);
        form.appendChild(input);

        document.body.appendChild(form);
        form.submit();
      } catch (err) {
        this.error = err.message;
        this.loading = false;
      }
    },

    get installUrl() {
      if (!this.appSlug) return null;
      return `https://github.com/apps/${this.appSlug}/installations/new`;
    },

    openInstallPage() {
      if (this.installUrl) {
        window.open(this.installUrl, "_blank");
      }
    },

    startInstallPoll() {
      if (!this.tenantId) return;
      this.installPollTimer = setInterval(() => this.checkInstallation(), 3000);
    },

    async checkInstallation() {
      if (!this.tenantId) return;
      try {
        const res = await fetch(
          `/api/admin/integrations/github/installation-status?tenantId=${encodeURIComponent(this.tenantId)}`,
        );
        if (!res.ok) return;
        const data = await res.json();
        if (data.installed) {
          this.installed = true;
          this.step = 4;
          clearInterval(this.installPollTimer);
          this.installPollTimer = null;
          // Refresh parent integrations + progress
          this.$dispatch("github-installed");
        }
      } catch {
        // Keep polling
      }
    },

    skipInstall() {
      clearInterval(this.installPollTimer);
      this.installPollTimer = null;
      this.step = 4;
    },

    destroy() {
      if (this.installPollTimer) clearInterval(this.installPollTimer);
    },
  }));

  Alpine.data("zendeskSetup", () => ({
    subdomain: "",
    email: "",
    apiToken: "",
    loading: false,
    error: null,
    success: null,

    async submitCredentials() {
      this.loading = true;
      this.error = null;
      this.success = null;
      try {
        const response = await fetch(
          "/api/admin/integrations/zendesk/configure",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              credentials: {
                subdomain: this.subdomain,
                email: this.email,
                apiToken: this.apiToken,
              },
            }),
          },
        );
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
        this.success =
          data.automation?.message || "Zendesk configured successfully!";
      } catch (err) {
        this.error = err.message;
      } finally {
        this.loading = false;
      }
    },
  }));

  Alpine.data("gchatSetup", () => ({
    // Shared state
    mode: null, // null = choose, "upload", "guided"
    loading: false,
    draftSaving: false,
    error: null,
    success: null,
    webhookInfo: null,
    draftSaved: false,

    // Upload flow
    serviceAccountKey: "",

    // Guided wizard flow
    step: 1,
    gcpProjectId: "",
    oauthClientId: "",
    oauthClientSecret: "",
    copied: null, // tracks which value was just copied

    get jsOrigin() {
      return window.location.origin;
    },

    get webhookBaseUrl() {
      return this.$data?.serviceBaseUrl || window.location.origin;
    },

    get oauthRedirectUri() {
      return `${this.webhookBaseUrl}/api/admin/integrations/gchat/oauth/callback`;
    },

    get consentScreenUrl() {
      const p = this.gcpProjectId;
      return p
        ? `https://console.cloud.google.com/apis/credentials/consent?project=${p}`
        : null;
    },

    get createCredentialUrl() {
      const p = this.gcpProjectId;
      return p
        ? `https://console.cloud.google.com/apis/credentials/oauthclient?project=${p}`
        : null;
    },

    async init() {
      await this.loadDraft();
    },

    async nextStep() {
      this.error = null;
      this.step++;
      if (this.mode === "guided") {
        await this.saveDraft();
      }
    },

    async prevStep() {
      this.error = null;
      this.step--;
      if (this.mode === "guided") {
        await this.saveDraft();
      }
    },

    async loadDraft() {
      try {
        const response = await fetch("/api/admin/integrations/gchat/draft?view=guided");
        const data = await response.json();
        if (!response.ok) {
          throw new Error(data.error || `HTTP ${response.status}`);
        }
        if (!data.draft) {
          return;
        }
        this.mode = data.draft.mode ?? this.mode;
        this.step = data.draft.step ?? this.step;
        this.gcpProjectId = data.draft.gcpProjectId ?? this.gcpProjectId;
        this.oauthClientId = data.draft.oauthClientId ?? this.oauthClientId;
        this.oauthClientSecret =
          data.draft.oauthClientSecret ?? this.oauthClientSecret;
      } catch (err) {
        console.warn("Failed to load Google Chat draft", err);
      }
    },

    async saveDraft(showSavedState = false) {
      if (this.mode !== "guided") {
        return;
      }

      this.draftSaving = true;
      this.error = null;

      try {
        const response = await fetch("/api/admin/integrations/gchat/draft", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            mode: this.mode,
            step: this.step,
            gcpProjectId: this.gcpProjectId,
            oauthClientId: this.oauthClientId,
            oauthClientSecret: this.oauthClientSecret,
          }),
        });
        const data = await response.json();
        if (!response.ok) {
          throw new Error(data.error || `HTTP ${response.status}`);
        }
        if (data.draft) {
          this.mode = data.draft.mode ?? this.mode;
          this.step = data.draft.step ?? this.step;
          this.gcpProjectId = data.draft.gcpProjectId ?? this.gcpProjectId;
          this.oauthClientId = data.draft.oauthClientId ?? this.oauthClientId;
          this.oauthClientSecret =
            data.draft.oauthClientSecret ?? this.oauthClientSecret;
        }
        if (showSavedState) {
          this.draftSaved = true;
          setTimeout(() => {
            this.draftSaved = false;
          }, 2000);
        }
      } catch (err) {
        this.error = err.message;
      } finally {
        this.draftSaving = false;
      }
    },

    copyToClipboard(text, label) {
      navigator.clipboard.writeText(text);
      this.copied = label;
      setTimeout(() => { this.copied = null; }, 2000);
    },

    // --- Upload flow ---
    async uploadServiceAccount() {
      this.loading = true;
      this.error = null;
      this.success = null;
      try {
        const response = await fetch(
          "/api/admin/integrations/gchat/upload-service-account",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              serviceAccountKey: this.serviceAccountKey,
            }),
          },
        );
        const data = await response.json();
        if (!response.ok)
          throw new Error(data.error || `HTTP ${response.status}`);
        this.success = "Service account uploaded successfully!";
        this.webhookInfo = {
          endpoint: data.webhookEndpoint || `${this.webhookBaseUrl}/webhooks/gchat`,
          projectId: data.projectId,
        };
      } catch (err) {
        this.error = err.message;
      } finally {
        this.loading = false;
      }
    },

    // --- Guided OAuth flow ---
    async connectWithGoogle() {
      this.loading = true;
      this.error = null;
      try {
        void this.saveDraft();
        const scopes = [
          "https://www.googleapis.com/auth/cloud-platform",
          "https://www.googleapis.com/auth/chat.messages.readonly",
        ].join(" ");
        const formatGoogleOauthError = (errorType) => {
          if (errorType === "popup_closed") {
            return `Google sign-in popup was closed before authorization finished. Allow popups for this site, verify that ${window.location.origin} is an authorized JavaScript origin in Google Cloud, or use Continue in this tab.`;
          }
          if (errorType === "popup_failed_to_open") {
            return `Google sign-in popup could not open. Allow popups for this site, verify that ${window.location.origin} is an authorized JavaScript origin in Google Cloud, or use Continue in this tab.`;
          }
          if (errorType === "access_denied") {
            return "Google access was denied before setup completed. Try again and approve the requested permissions, or use Continue in this tab.";
          }
          return errorType
            ? `Google OAuth error: ${errorType}`
            : "Google OAuth popup failed";
        };

        // Use Google Identity Services popup — no redirect URI needed
        const codeClient = google.accounts.oauth2.initCodeClient({
          client_id: this.oauthClientId,
          scope: scopes,
          include_granted_scopes: true,
          ux_mode: "popup",
          select_account: true,
          callback: async (response) => {
            if (response.error) {
              this.error = formatGoogleOauthError(response.error);
              this.loading = false;
              return;
            }
            // Exchange the code via our backend
            try {
              const exchangeResponse = await fetch(
                "/api/admin/integrations/gchat/oauth/exchange",
                {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({
                    code: response.code,
                    gcpProjectId: this.gcpProjectId,
                    oauthClientId: this.oauthClientId,
                    oauthClientSecret: this.oauthClientSecret,
                    redirectUri: window.location.origin,
                  }),
                },
              );
              const result = await exchangeResponse.json();
              if (!exchangeResponse.ok)
                throw new Error(result.error || `HTTP ${exchangeResponse.status}`);

              this.success = result.message || "Google Chat configured!";
              if (result.webhookInfo) {
                this.webhookInfo = result.webhookInfo;
              }
              this.step = 5; // done
            } catch (err) {
              this.error = err.message;
            } finally {
              this.loading = false;
            }
          },
          error_callback: (error) => {
            this.error = formatGoogleOauthError(error?.type);
            this.loading = false;
          },
        });
        codeClient.requestCode();
      } catch (err) {
        this.error = err.message;
        this.loading = false;
      }
    },

    async connectWithGoogleInCurrentTab() {
      this.loading = true;
      this.error = null;
      try {
        await this.saveDraft();
        window.location.assign("/api/admin/integrations/gchat/oauth/start");
      } catch (err) {
        this.error = err.message;
        this.loading = false;
      }
    },
  }));

  Alpine.data("slackSetup", () => ({
    mode: null, // null = choose, "create", "existing"
    step: 1,
    appName: "ticket-to-pr",
    botToken: "",
    signingSecret: "",
    loading: false,
    error: null,
    success: null,
    webhookUrl: null,
    copied: null,

    openManifestFlow() {
      const baseUrl = this.$data?.serviceBaseUrl || window.location.origin;
      const manifest = {
        display_information: {
          name: this.appName,
          description: "Turns support tickets into pull requests",
          background_color: "#0f1117",
        },
        features: {
          bot_user: {
            display_name: this.appName,
            always_online: true,
          },
        },
        oauth_config: {
          scopes: {
            bot: [
              "app_mentions:read",
              "chat:write",
              "channels:join",
              "channels:history",
              "files:read",
              "groups:history",
              "im:history",
              "mpim:history",
              "users:read",
            ],
          },
        },
        settings: {
          event_subscriptions: {
            request_url: `${baseUrl}/webhooks/slack`,
            bot_events: [
              "app_mention",
              "message.channels",
              "message.groups",
              "message.im",
              "message.mpim",
            ],
          },
          org_deploy_enabled: false,
          socket_mode_enabled: false,
          token_rotation_enabled: false,
        },
      };

      const createUrl = `https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(JSON.stringify(manifest))}`;
      window.open(createUrl, "_blank");
      this.step = 2;
    },

    async submitCredentials() {
      this.loading = true;
      this.error = null;
      this.success = null;
      try {
        const response = await fetch(
          "/api/admin/integrations/slack/configure",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              credentials: {
                botToken: this.botToken,
                signingSecret: this.signingSecret,
              },
            }),
          },
        );
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || data.details || `HTTP ${response.status}`);
        this.success = "Slack connected successfully!";
        this.webhookUrl = (this.$data?.serviceBaseUrl || window.location.origin) + "/webhooks/slack";
      } catch (err) {
        this.error = err.message;
      } finally {
        this.loading = false;
      }
    },

    copyToClipboard(text, label) {
      navigator.clipboard.writeText(text);
      this.copied = label;
      setTimeout(() => { this.copied = null; }, 2000);
    },
  }));

  // --- Coding Agent Setup Components ---

  Alpine.data("codexSetup", () => ({
    authMethod: null, // null | 'device_code' | 'api_key'
    apiKey: "",
    model: "",
    loading: false,
    error: null,
    success: null,
    // Device code state
    userCode: "",
    verificationUrl: "",
    sessionId: null,
    pollTimer: null,

    resetMethod() {
      this.authMethod = null;
      this.error = null;
      this.loading = false;
      if (this.pollTimer) { clearInterval(this.pollTimer); this.pollTimer = null; }
    },

    // --- Device Code ---
    async startDeviceCode() {
      this.authMethod = "device_code";
      this.error = null;
      try {
        const response = await fetch(
          "/api/admin/integrations/codex/device-code/start",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({}),
          },
        );
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);

        this.userCode = data.userCode;
        this.verificationUrl = data.verificationUrl;
        this.sessionId = data.sessionId;

        // Start polling
        this.pollTimer = setInterval(() => this.pollDeviceCode(), (data.interval || 5) * 1000);
      } catch (err) {
        this.error = err.message;
        this.authMethod = null;
      }
    },

    async pollDeviceCode() {
      try {
        const response = await fetch(
          "/api/admin/integrations/codex/device-code/poll",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ sessionId: this.sessionId }),
          },
        );
        const data = await response.json();

        if (data.status === "complete") {
          clearInterval(this.pollTimer);
          this.pollTimer = null;
          this.success = "Codex connected via ChatGPT login!";
        } else if (data.status === "error") {
          clearInterval(this.pollTimer);
          this.pollTimer = null;
          this.error = data.error || "Device code flow failed";
          this.authMethod = null;
        }
        // "pending" — keep polling
      } catch {
        // Network error — keep polling
      }
    },

    // --- API Key ---
    async submitApiKey() {
      this.loading = true;
      this.error = null;
      this.success = null;
      try {
        const credentials = { apiKey: this.apiKey, authMethod: "api_key" };
        if (this.model) credentials.model = this.model;

        const response = await fetch(
          "/api/admin/integrations/codex/configure",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ credentials }),
          },
        );
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || data.details || `HTTP ${response.status}`);
        this.success = "Codex connected with API key!";
      } catch (err) {
        this.error = err.message;
      } finally {
        this.loading = false;
      }
    },

    destroy() {
      if (this.pollTimer) clearInterval(this.pollTimer);
    },
  }));

  Alpine.data("claudeCodeSetup", () => ({
    apiKey: "",
    model: "",
    loading: false,
    error: null,
    success: null,

    async submitApiKey() {
      this.loading = true;
      this.error = null;
      this.success = null;
      try {
        const credentials = { apiKey: this.apiKey, authMethod: "api_key" };
        if (this.model) credentials.model = this.model;

        const response = await fetch(
          "/api/admin/integrations/claude_code/configure",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ credentials }),
          },
        );
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || data.details || `HTTP ${response.status}`);
        this.success = "Claude Code connected!";
      } catch (err) {
        this.error = err.message;
      } finally {
        this.loading = false;
      }
    },
  }));

  Alpine.data("openCodeSetup", () => ({
    provider: "copilot",
    apiKey: "",
    model: "",
    loading: false,
    error: null,
    success: null,
    deviceCodeActive: false,
    userCode: "",
    verificationUrl: "",
    sessionId: null,
    pollTimer: null,

    async submitApiKey() {
      this.loading = true;
      this.error = null;
      this.success = null;
      try {
        const credentials = {
          apiKey: this.apiKey,
          provider: this.provider,
          authMethod: "api_key",
        };
        if (this.model) credentials.model = this.model;

        const response = await fetch(
          "/api/admin/integrations/opencode/configure",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ credentials }),
          },
        );
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || data.details || `HTTP ${response.status}`);
        this.success = "OpenCode connected with API key!";
      } catch (err) {
        this.error = err.message;
      } finally {
        this.loading = false;
      }
    },

    async startDeviceCode() {
      this.loading = true;
      this.error = null;
      try {
        const response = await fetch(
          "/api/admin/integrations/opencode/device-code/start",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({}),
          },
        );
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);

        this.userCode = data.userCode;
        this.verificationUrl = data.verificationUrl;
        this.sessionId = data.sessionId;
        this.deviceCodeActive = true;
        this.loading = false;

        // Start polling
        this.pollTimer = setInterval(() => this.pollDeviceCode(), (data.interval || 5) * 1000);
      } catch (err) {
        this.error = err.message;
        this.loading = false;
      }
    },

    async pollDeviceCode() {
      try {
        const response = await fetch(
          "/api/admin/integrations/opencode/device-code/poll",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ sessionId: this.sessionId }),
          },
        );
        const data = await response.json();

        if (data.status === "complete") {
          clearInterval(this.pollTimer);
          this.deviceCodeActive = false;
          this.success = "OpenCode connected via GitHub Copilot!";
        } else if (data.status === "error") {
          clearInterval(this.pollTimer);
          this.deviceCodeActive = false;
          this.error = data.error || "Device code flow failed";
        }
      } catch {
        // Network error — keep polling
      }
    },

    destroy() {
      if (this.pollTimer) clearInterval(this.pollTimer);
    },
  }));

  // --- Environments Panel ---
  Alpine.data("environmentsPanel", () => ({
    environments: [],
    error: null,
    newBackend: "local",
    newName: "",
    newIsDefault: false,
    _autoNamed: true,

    // Backend-specific config fields
    sshHost: "",
    sshPort: "22",
    sshUsername: "ubuntu",
    sshPrivateKey: "",
    sshKnownHostsPath: "",
    sshAllowInsecureHostKey: false,
    dockerImage: "",
    dockerMemory: "",
    e2bApiKey: "",
    e2bTemplate: "",
    e2bTimeout: "",

    // Editing state
    editingId: null,
    editName: "",
    editConfig: {},
    editIsDefault: false,

    // Test connectivity
    testingId: null,
    testResult: null,

    async init() {
      await this.loadEnvironments();
      this.$watch("newBackend", () => this.autoName());
    },

    autoName() {
      if (!this._autoNamed) return;
      const names = { local: "Local Dev", docker: "Docker Dev", ssh: "SSH Remote", e2b: "E2B Cloud" };
      this.newName = names[this.newBackend] || this.newBackend;
    },

    onNameInput() {
      this._autoNamed = false;
    },

    resetForm() {
      this.newBackend = "local";
      this.newName = "";
      this.newIsDefault = false;
      this._autoNamed = true;
      this.sshHost = "";
      this.sshPort = "22";
      this.sshUsername = "ubuntu";
      this.sshPrivateKey = "";
      this.sshKnownHostsPath = "";
      this.sshAllowInsecureHostKey = false;
      this.dockerImage = "";
      this.dockerMemory = "";
      this.e2bApiKey = "";
      this.e2bTemplate = "";
      this.e2bTimeout = "";
      this.autoName();
    },

    buildConfig() {
      switch (this.newBackend) {
        case "ssh": {
          const cfg = { host: this.sshHost };
          if (this.sshPort && this.sshPort !== "22") cfg.port = parseInt(this.sshPort, 10);
          if (this.sshUsername) cfg.username = this.sshUsername;
          if (this.sshPrivateKey) cfg.private_key = this.sshPrivateKey;
          if (this.sshKnownHostsPath) cfg.known_hosts_path = this.sshKnownHostsPath;
          if (this.sshAllowInsecureHostKey) cfg.allow_insecure_host_key = true;
          return cfg;
        }
        case "docker": {
          const cfg = {};
          if (this.dockerImage) cfg.image = this.dockerImage;
          if (this.dockerMemory) cfg.memory_mb = parseInt(this.dockerMemory, 10);
          return cfg;
        }
        case "e2b": {
          const cfg = { api_key: this.e2bApiKey };
          if (this.e2bTemplate) cfg.template_id = this.e2bTemplate;
          if (this.e2bTimeout) cfg.timeout_seconds = parseInt(this.e2bTimeout, 10);
          return cfg;
        }
        default:
          return {};
      }
    },

    validateForm() {
      if (!this.newName) return "Name is required";
      if (this.newBackend === "ssh" && !this.sshHost) return "SSH host is required";
      if (this.newBackend === "e2b" && !this.e2bApiKey) return "E2B API key is required";
      return null;
    },

    configSummary(env) {
      const cfg = env.config || {};
      switch (env.backend) {
        case "ssh": {
          const user = cfg.username || "ubuntu";
          const port = cfg.port && cfg.port !== 22 ? `:${cfg.port}` : "";
          const flags = [];
          if (cfg.known_hosts_path) flags.push("known hosts");
          if (cfg.allow_insecure_host_key) flags.push("insecure host key");
          const suffix = flags.length > 0 ? ` (${flags.join(", ")})` : "";
          return cfg.host ? `${user}@${cfg.host}${port}${suffix}` : "";
        }
        case "docker":
          return cfg.image || "";
        case "e2b": {
          const parts = [];
          if (cfg.template_id) parts.push(`template: ${cfg.template_id}`);
          if (cfg.timeout_seconds) parts.push(`timeout: ${cfg.timeout_seconds}s`);
          return parts.join(", ") || (cfg.api_key ? "configured" : "");
        }
        case "local":
          return "local filesystem";
        default:
          return "";
      }
    },

    async loadEnvironments() {
      try {
        const res = await fetch("/api/admin/environments");
        if (res.ok) {
          this.environments = await res.json();
        }
      } catch (e) {
        this.error = "Failed to load environments";
      }
    },

    async createEnv() {
      const validationError = this.validateForm();
      if (validationError) {
        this.error = validationError;
        return;
      }
      this.error = null;
      try {
        const res = await fetch("/api/admin/environments", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            backend: this.newBackend,
            name: this.newName,
            isDefault: this.newIsDefault,
            config: this.buildConfig(),
          }),
        });
        if (res.ok) {
          this.resetForm();
          await this.loadEnvironments();
        } else {
          const data = await res.json();
          this.error = data.error || "Failed to create environment";
        }
      } catch {
        this.error = "Network error";
      }
    },

    async deleteEnv(id) {
      if (!confirm("Delete this environment config?")) return;
      try {
        await fetch(`/api/admin/environments/${id}`, { method: "DELETE" });
        await this.loadEnvironments();
      } catch {
        this.error = "Failed to delete environment";
      }
    },

    startEdit(env) {
      this.editingId = env.id;
      this.editName = env.name;
      this.editConfig = JSON.parse(JSON.stringify(env.config || {}));
      this.editIsDefault = env.isDefault;
    },

    cancelEdit() {
      this.editingId = null;
      this.editName = "";
      this.editConfig = {};
      this.editIsDefault = false;
    },

    async saveEdit() {
      try {
        const res = await fetch(`/api/admin/environments/${this.editingId}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: this.editName,
            config: this.editConfig,
            isDefault: this.editIsDefault,
          }),
        });
        if (res.ok) {
          this.cancelEdit();
          await this.loadEnvironments();
        } else {
          const data = await res.json();
          this.error = data.error || "Failed to update environment";
        }
      } catch {
        this.error = "Network error";
      }
    },

    async testConnection(id) {
      this.testingId = id;
      this.testResult = null;
      try {
        const res = await fetch(`/api/admin/environments/${id}/test`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
        });
        this.testResult = await res.json();
      } catch {
        this.testResult = { ok: false, message: "Network error" };
      } finally {
        this.testingId = null;
      }
    },

    iconForBackend(backend) {
      const icons = { local: "💻", docker: "🐳", ssh: "🔑", e2b: "☁️" };
      return icons[backend] || "⚙️";
    },
  }));

  // --- Repos Panel ---
  Alpine.data("reposPanel", () => ({
    repos: [],
    search: "",
    statusFilter: "all",
    selectedRepoIds: [],
    selectionBusy: false,
    expandedRepoId: null,
    githubManageUrl: null,
    loadingRepos: false,
    stats: { totalCount: 0, activeCount: 0, selectedCount: 0, profiledCount: 0 },
    filteredCount: 0,
    error: null,
    page: 1,
    perPage: 20,

    async init() {
      await Promise.all([this.loadRepos(), this.loadGithubUrl()]);
      this.$watch("search", () => { this.page = 1; this.loadRepos(); });
      this.$watch("statusFilter", () => { this.page = 1; this.loadRepos(); });
    },

    get totalPages() {
      return Math.max(1, Math.ceil(this.filteredCount / this.perPage));
    },

    get allVisibleSelected() {
      return this.repos.length > 0 && this.repos.every((repo) => this.selectedRepoIds.includes(repo.id));
    },

    toggleSelectAllVisible() {
      if (this.allVisibleSelected) {
        this.selectedRepoIds = this.selectedRepoIds.filter((id) => !this.repos.some((repo) => repo.id === id));
        return;
      }
      const visibleIds = this.repos.map((repo) => repo.id);
      this.selectedRepoIds = [...new Set([...this.selectedRepoIds, ...visibleIds])];
    },

    toggleRepoSelection(id) {
      if (this.selectedRepoIds.includes(id)) {
        this.selectedRepoIds = this.selectedRepoIds.filter((value) => value !== id);
        return;
      }
      this.selectedRepoIds = [...this.selectedRepoIds, id];
    },

    goToPage(p) {
      if (p < 1 || p > this.totalPages) return;
      this.page = p;
      this.loadRepos();
    },

    async loadRepos() {
      this.loadingRepos = true;
      this.error = null;
      try {
        const params = new URLSearchParams({
          limit: String(this.perPage),
          offset: String((this.page - 1) * this.perPage),
        });
        if (this.search.trim()) params.set("search", this.search.trim());
        if (this.statusFilter !== "all") params.set("status", this.statusFilter);

        const res = await fetch(`/api/admin/repos?${params}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        this.repos = data.repos;
        this.filteredCount = data.filteredCount;
        this.stats = {
          totalCount: data.totalCount,
          activeCount: data.activeCount,
          selectedCount: data.selectedCount,
          profiledCount: data.profiledCount,
        };
        const visibleIds = new Set(this.repos.map((repo) => repo.id));
        this.selectedRepoIds = this.selectedRepoIds.filter((id) => visibleIds.has(id));
      } catch (err) {
        this.error = `Failed to load repos: ${err.message}`;
      } finally {
        this.loadingRepos = false;
      }
    },

    async loadGithubUrl() {
      try {
        const res = await fetch("/api/admin/repos/github-manage-url");
        if (res.ok) {
          const data = await res.json();
          this.githubManageUrl = data.url;
        }
      } catch {
        // Silently ignore
      }
    },

    toggleDetail(id) {
      this.expandedRepoId = this.expandedRepoId === id ? null : id;
    },

    async updateSelection(isSelected) {
      if (this.selectedRepoIds.length === 0) return;

      this.selectionBusy = true;
      this.error = null;
      try {
        const response = await fetch("/api/admin/repos/selection", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            repoIds: this.selectedRepoIds,
            isSelected,
            profileSelected: isSelected,
          }),
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
        this.selectedRepoIds = [];
        await this.loadRepos();
      } catch (err) {
        this.error = `Failed to update repo selection: ${err.message}`;
      } finally {
        this.selectionBusy = false;
      }
    },

    timeAgo(dateStr) {
      if (!dateStr) return "";
      const seconds = Math.floor((Date.now() - new Date(dateStr).getTime()) / 1000);
      if (seconds < 60) return "just now";
      const minutes = Math.floor(seconds / 60);
      if (minutes < 60) return `${minutes}m ago`;
      const hours = Math.floor(minutes / 60);
      if (hours < 24) return `${hours}h ago`;
      const days = Math.floor(hours / 24);
      if (days < 30) return `${days}d ago`;
      return new Date(dateStr).toLocaleDateString();
    },
  }));

  // --- Sessions Panel ---
  Alpine.data("sessionsPanel", () => ({
    sessions: [],
    error: null,

    async init() {
      await this.loadSessions();
    },

    async loadSessions() {
      try {
        const res = await fetch("/api/admin/sessions?limit=20");
        if (res.ok) {
          this.sessions = await res.json();
        }
      } catch (e) {
        this.error = "Failed to load sessions";
      }
    },

    async cancelSession(id) {
      if (!confirm("Cancel this session?")) return;
      try {
        const res = await fetch(`/api/admin/sessions/${id}/cancel`, {
          method: "POST",
        });
        if (res.ok) {
          await this.loadSessions();
        } else {
          const data = await res.json();
          this.error = data.error || "Failed to cancel session";
        }
      } catch {
        this.error = "Network error";
      }
    },
  }));
});
