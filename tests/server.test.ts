import { describe, it, expect, vi } from "vitest";

// The router imports exchange, which imports jose; mock jose so the import graph
// loads under Node without real crypto.
vi.mock("jose", () => ({
  createRemoteJWKSet: vi.fn(() => ({})),
  jwtVerify: vi.fn(),
  importPKCS8: vi.fn(async () => ({})),
  SignJWT: class {
    setProtectedHeader() {
      return this;
    }
    setIssuer() {
      return this;
    }
    setIssuedAt() {
      return this;
    }
    setExpirationTime() {
      return this;
    }
    async sign() {
      return "app.jwt.token";
    }
  },
}));

import { handleRequest } from "../src/server";

describe("handleRequest routing", () => {
  it("GET /healthz returns 200 { ok: true }", async () => {
    const res = await handleRequest(
      new Request("http://localhost/healthz", { method: "GET" }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it("unknown routes return 404", async () => {
    const res = await handleRequest(
      new Request("http://localhost/nope", { method: "GET" }),
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not found" });
  });

  it("wrong method on the exchange route is a 404", async () => {
    const res = await handleRequest(
      new Request("http://localhost/github-app-token-exchange", {
        method: "GET",
      }),
    );
    expect(res.status).toBe(404);
  });
});
