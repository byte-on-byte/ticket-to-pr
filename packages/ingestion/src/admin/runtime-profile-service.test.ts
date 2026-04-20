import { describe, expect, it } from "vitest";

import {
  createRuntimeProfileInput,
  getRuntimeCatalog,
} from "./runtime-profile-service.js";

describe("createRuntimeProfileInput", () => {
  it("normalizes the example codex runtime profile input", () => {
    const input = createRuntimeProfileInput({
      tenantId: " acme ",
      profileKey: " default ",
      content: {
        model: "gpt-5-codex",
        skillBundles: [" using-superpowers "],
      },
    });

    expect(input.profileKey).toBe("default");
    expect(input.tenantId).toBe("acme");
    expect(input.content.runtimeFamily).toBe("codex");
    expect(input.content.skillBundles).toEqual(["using-superpowers"]);
    expect(input.content.pluginBundles).toEqual([]);
    expect(input.isDefault).toBe(false);
    expect(input.isActive).toBe(true);
  });
});

describe("getRuntimeCatalog", () => {
  it("returns the codex runtime family alongside bundle catalogs", () => {
    expect(getRuntimeCatalog()).toMatchObject({
      runtimeFamily: "codex",
      skills: expect.any(Array),
      plugins: expect.any(Array),
    });
  });
});
