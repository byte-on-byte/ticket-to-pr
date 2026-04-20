import { describe, expect, it } from "vitest";

import { createRuntimeProfileInput } from "./runtime-profile-service.js";

describe("createRuntimeProfileInput", () => {
  it("normalizes runtime family for codex profiles", () => {
    const input = createRuntimeProfileInput({
      tenantId: "acme",
      profileKey: "default",
      content: {
        model: "gpt-5-codex",
        skillBundles: ["using-superpowers"],
      },
    });

    expect(input.profileKey).toBe("default");
    expect(input.content.runtimeFamily).toBe("codex");
  });
});
