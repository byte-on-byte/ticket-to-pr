/* global Alpine */

document.addEventListener("alpine:init", () => {
  Alpine.data("adminDashboard", () => ({
    integrations: [],
    loading: true,
    error: null,
    expandedId: null,
    setupMessage: null,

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
      const icons = { github: "GH", zendesk: "ZD", gchat: "GC" };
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
});
