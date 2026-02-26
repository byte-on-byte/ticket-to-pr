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

  // --- Coding Agent Setup Components ---

  Alpine.data("codexSetup", () => ({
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

    async startDeviceCode() {
      this.loading = true;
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
          this.deviceCodeActive = false;
          this.success = "Codex connected via ChatGPT login!";
        } else if (data.status === "error") {
          clearInterval(this.pollTimer);
          this.deviceCodeActive = false;
          this.error = data.error || "Device code flow failed";
        }
        // "pending" — keep polling
      } catch {
        // Network error — keep polling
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
});
