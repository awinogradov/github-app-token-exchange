import { describe, it, expect, vi, beforeEach } from "vitest";

// Mock `jose` so tests exercise this service's logic, not real crypto/JWKS.
const mocks = vi.hoisted(() => ({ jwtVerify: vi.fn() }));

vi.mock("jose", () => ({
  createRemoteJWKSet: vi.fn(() => ({})),
  jwtVerify: mocks.jwtVerify,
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

import { handleTokenExchange, filterPermissions } from "../src/exchange";

function postReq(body: unknown, raw?: string): Request {
  return new Request("http://localhost/github-app-token-exchange", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: raw ?? JSON.stringify(body),
  });
}

function validClaims(owner = "octocat", repo = "octocat/hello-world") {
  mocks.jwtVerify.mockResolvedValue({
    payload: { repository: repo, repository_owner: owner },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("filterPermissions", () => {
  it("keeps allowlisted permissions and drops the rest", () => {
    expect(
      filterPermissions({
        contents: "write",
        issues: "read",
        pull_requests: "write",
        metadata: "read",
        checks: "write",
        administration: "write", // not in allowlist
        secrets: "write", // not in allowlist
      }),
    ).toEqual({
      contents: "write",
      issues: "read",
      pull_requests: "write",
      metadata: "read",
      checks: "write",
    });
  });

  it("returns an empty object for non-object input", () => {
    expect(filterPermissions(undefined)).toEqual({});
    expect(filterPermissions("nope")).toEqual({});
    expect(filterPermissions(null)).toEqual({});
  });

  it("ignores non-string permission values", () => {
    expect(filterPermissions({ contents: 123, issues: "write" })).toEqual({
      issues: "write",
    });
  });
});

describe("handleTokenExchange", () => {
  it("returns 400 on malformed JSON", async () => {
    const res = await handleTokenExchange(postReq(null, "not json"));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "request body must be valid JSON" });
  });

  it("returns 400 when oidc_token is missing", async () => {
    const res = await handleTokenExchange(postReq({}));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "oidc_token is required" });
  });

  it("returns 401 when OIDC verification fails", async () => {
    mocks.jwtVerify.mockRejectedValue(new Error("bad signature"));
    const res = await handleTokenExchange(postReq({ oidc_token: "garbage" }));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "invalid OIDC token" });
  });

  it("returns 401 when repository claims are absent", async () => {
    mocks.jwtVerify.mockResolvedValue({ payload: {} });
    const res = await handleTokenExchange(postReq({ oidc_token: "t" }));
    expect(res.status).toBe(401);
  });

  it("returns 403 when the owner is not allowlisted", async () => {
    validClaims("evil-corp", "evil-corp/repo");
    const res = await handleTokenExchange(postReq({ oidc_token: "t" }));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "repository owner not allowed" });
  });

  it("mints a scoped token on the happy path and returns GitHub's body", async () => {
    validClaims();
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      const u = String(url);
      if (u.endsWith("/installation")) {
        return Response.json({ id: 42 }, { status: 200 });
      }
      return Response.json(
        { token: "ghs_secret", expires_at: "2026-06-07T12:00:00Z" },
        { status: 201 },
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const res = await handleTokenExchange(
      postReq({
        oidc_token: "t",
        permissions: { contents: "write", administration: "write" },
      }),
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      token: "ghs_secret",
      expires_at: "2026-06-07T12:00:00Z",
    });

    // Installation lookup hit the right repo.
    expect(String(fetchMock.mock.calls[0]![0])).toContain(
      "/repos/octocat/hello-world/installation",
    );

    // Token mint used the installation id, repo name only, and filtered perms.
    const mintCall = fetchMock.mock.calls[1]!;
    expect(String(mintCall[0])).toContain(
      "/app/installations/42/access_tokens",
    );
    const sentBody = JSON.parse((mintCall[1] as RequestInit).body as string);
    expect(sentBody.repositories).toEqual(["hello-world"]);
    expect(sentBody.permissions).toEqual({ contents: "write" }); // administration dropped
  });

  it("returns 502 when the installation lookup fails", async () => {
    validClaims();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ message: "Not Found" }, { status: 404 })),
    );
    const res = await handleTokenExchange(postReq({ oidc_token: "t" }));
    expect(res.status).toBe(502);
  });

  it("returns 502 when the token mint fails", async () => {
    validClaims();
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      const u = String(url);
      if (u.endsWith("/installation")) {
        return Response.json({ id: 42 }, { status: 200 });
      }
      return Response.json({ message: "boom" }, { status: 500 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const res = await handleTokenExchange(postReq({ oidc_token: "t" }));
    expect(res.status).toBe(502);
  });
});
