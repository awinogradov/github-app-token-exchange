import { describe, it, expect } from "vitest";
import { loadConfig } from "../src/config";

const PEM = "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----";

function base(overrides: Record<string, string | undefined> = {}) {
  return {
    APP_ID: "123456",
    APP_PRIVATE_KEY: PEM,
    EXPECTED_OIDC_AUDIENCE: "my-aud",
    ...overrides,
  };
}

describe("loadConfig", () => {
  it("loads a valid configuration with defaults", () => {
    const cfg = loadConfig(base());
    expect(cfg.appId).toBe("123456");
    expect(cfg.clientId).toBe("");
    expect(cfg.privateKeyPem).toBe(PEM);
    expect(cfg.expectedAudience).toBe("my-aud");
    expect(cfg.allowedOwners).toEqual([]);
    expect(cfg.requiredWorkflowRef).toBeUndefined();
    expect(cfg.port).toBe(3000);
    expect(cfg.logLevel).toBe("info");
  });

  it("reads APP_CLIENT_ID, falling back to '' when blank", () => {
    expect(loadConfig(base({ APP_CLIENT_ID: "Iv23liABCDEF" })).clientId).toBe(
      "Iv23liABCDEF",
    );
    expect(loadConfig(base({ APP_CLIENT_ID: "  " })).clientId).toBe("");
  });

  it("reads REQUIRED_WORKFLOW_REF, treating blank as undefined", () => {
    const ref = "acme/repo/.github/workflows/bot.yml@refs/heads/main";
    expect(loadConfig(base({ REQUIRED_WORKFLOW_REF: ref })).requiredWorkflowRef).toBe(
      ref,
    );
    expect(
      loadConfig(base({ REQUIRED_WORKFLOW_REF: "  " })).requiredWorkflowRef,
    ).toBeUndefined();
  });

  it("requires APP_ID", () => {
    expect(() => loadConfig(base({ APP_ID: undefined }))).toThrow(/APP_ID/);
  });

  it("rejects non-numeric APP_ID", () => {
    expect(() => loadConfig(base({ APP_ID: "abc" }))).toThrow(/numeric/);
  });

  it("requires a private key in some form", () => {
    expect(() =>
      loadConfig(base({ APP_PRIVATE_KEY: undefined })),
    ).toThrow(/APP_PRIVATE_KEY/);
  });

  it("rejects an APP_PRIVATE_KEY that is not PEM", () => {
    expect(() => loadConfig(base({ APP_PRIVATE_KEY: "nope" }))).toThrow(
      /APP_PRIVATE_KEY/,
    );
  });

  it("prefers APP_PRIVATE_KEY_BASE64 over APP_PRIVATE_KEY", () => {
    const b64 = Buffer.from(PEM, "utf8").toString("base64");
    const cfg = loadConfig(
      base({ APP_PRIVATE_KEY: "-----BEGIN other-----", APP_PRIVATE_KEY_BASE64: b64 }),
    );
    expect(cfg.privateKeyPem).toBe(PEM);
  });

  it("rejects APP_PRIVATE_KEY_BASE64 that does not decode to PEM", () => {
    const b64 = Buffer.from("not a pem", "utf8").toString("base64");
    expect(() =>
      loadConfig(base({ APP_PRIVATE_KEY: undefined, APP_PRIVATE_KEY_BASE64: b64 })),
    ).toThrow(/did not decode to a PEM/);
  });

  it("requires EXPECTED_OIDC_AUDIENCE", () => {
    expect(() =>
      loadConfig(base({ EXPECTED_OIDC_AUDIENCE: undefined })),
    ).toThrow(/EXPECTED_OIDC_AUDIENCE/);
  });

  it("parses ALLOWED_OWNERS into a trimmed list, dropping blanks", () => {
    const cfg = loadConfig(base({ ALLOWED_OWNERS: " acme , , octocat ,, " }));
    expect(cfg.allowedOwners).toEqual(["acme", "octocat"]);
  });

  it("rejects an out-of-range PORT", () => {
    expect(() => loadConfig(base({ PORT: "70000" }))).toThrow(/PORT/);
  });

  it("rejects a non-numeric PORT", () => {
    expect(() => loadConfig(base({ PORT: "abc" }))).toThrow(/PORT/);
  });

  it("rejects an invalid LOG_LEVEL", () => {
    expect(() => loadConfig(base({ LOG_LEVEL: "verbose" }))).toThrow(
      /LOG_LEVEL/,
    );
  });

  it("accepts debug LOG_LEVEL", () => {
    expect(loadConfig(base({ LOG_LEVEL: "debug" })).logLevel).toBe("debug");
  });
});
