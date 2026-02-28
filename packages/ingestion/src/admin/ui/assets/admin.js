/* global Alpine */

document.addEventListener("alpine:init", () => {
  Alpine.data("adminDashboard", () => ({
    integrations: [],
    loading: true,
    error: null,
    expandedId: null,
    setupMessage: null,
    activeCodingAgent: null,

    get sourceIntegrations() {
      return this.integrations.filter(
        (i) => i.manifest.category === "source" || !i.manifest.category
      );
    },

    get codingAgentIntegrations() {
      return this.integrations.filter(
        (i) => i.manifest.category === "coding_agent"
      );
    },

    async init() {
      // Check URL params for setup status
      const params = new URLSearchParams(window.location.search);
      const setup = params.get("setup");
      const status = params.get("status");
      if (setup && status) {
        this.setupMessage = {
          type: status === "success" ? "success" : "error",
          text:
            status === "success"
              ? `${setup} connected successfully!`
              : `${setup} setup failed. Please try again.`,
        };
        window.history.replaceState({}, "", "/admin/");
      }

      await this.loadIntegrations();
      await this.loadActiveCodingAgent();
    },

    async loadIntegrations() {
      this.loading = true;
      this.error = null;
      try {
        const response = await fetch("/api/admin/integrations");
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        this.integrations = await response.json();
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
        error: "Error",
      };
      return labels[status] || status;
    },

    iconForIntegration(id) {
      const icons = {
        github: "GH",
        zendesk: "ZD",
        gchat: "GC",
        slack: "SL",
        codex: "CX",
        claude_code: "CC",
        opencode: "OC",
      };
      return icons[id] || "??";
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
      } catch (err) {
        this.error = `Health check failed: ${err.message}`;
      }
    },

    async disconnect(id) {
      if (!confirm(`Disconnect ${id}? This will remove stored credentials.`)) {
        return;
      }
      try {
        await fetch(`/api/admin/integrations/${id}/disconnect`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({}),
        });
        if (this.activeCodingAgent === id) {
          this.activeCodingAgent = null;
        }
        await this.loadIntegrations();
      } catch (err) {
        this.error = `Disconnect failed: ${err.message}`;
      }
    },
  }));

  Alpine.data("githubSetup", () => ({
    loading: false,
    error: null,

    async startManifestFlow() {
      this.loading = true;
      this.error = null;
      try {
        const response = await fetch(
          "/api/admin/integrations/github/manifest",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
          },
        );
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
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
    error: null,
    success: null,
    webhookInfo: null,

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

    nextStep() {
      this.error = null;
      this.step++;
    },

    prevStep() {
      this.error = null;
      this.step--;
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
          token: data.webhookToken,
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
        const scopes = "https://www.googleapis.com/auth/cloud-platform";

        // Use Google Identity Services popup — no redirect URI needed
        const codeClient = google.accounts.oauth2.initCodeClient({
          client_id: this.oauthClientId,
          scope: scopes,
          ux_mode: "popup",
          callback: async (response) => {
            if (response.error) {
              this.error = `Google OAuth error: ${response.error}`;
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
        });
        codeClient.requestCode();
      } catch (err) {
        this.error = err.message;
        this.loading = false;
      }
    },
  }));

  Alpine.data("slackSetup", () => ({
    botToken: "",
    signingSecret: "",
    loading: false,
    error: null,
    success: null,
    webhookUrl: null,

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
        if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
        this.success = "Slack connected successfully!";
        this.webhookUrl = window.location.origin + "/webhooks/slack";
      } catch (err) {
        this.error = err.message;
      } finally {
        this.loading = false;
      }
    },

    copyToClipboard() {
      navigator.clipboard.writeText(this.webhookUrl);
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
          return cfg.host ? `${user}@${cfg.host}${port}` : "";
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
