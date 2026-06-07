/**
 * Environment loading and validation.
 *
 * `loadConfig` is a pure function that validates an env bag and throws a clear
 * Error on the first problem — it is the unit-testable core. The module also
 * exports a `config` singleton: it runs `loadConfig` once at import and, on
 * failure, prints the message and exits the process so the server never starts
 * half-configured (and never leaks a stack trace). Secrets (the private key)
 * live only inside the returned object and are never passed to `log`.
 */

export type LogLevel = "info" | "debug";

export interface Config {
  appId: string;
  /**
   * The App's Client ID (e.g. "Iv23li..."), used as the `iss` of the minted App
   * JWT when set. GitHub now recommends Client ID over the numeric App ID; an
   * empty string means "fall back to appId". Never emitted as a blank `iss`.
   */
  clientId: string;
  /** Resolved PEM contents of the GitHub App private key (PKCS#8 or PKCS#1). */
  privateKeyPem: string;
  expectedAudience: string;
  /** Empty array means "allow any owner". */
  allowedOwners: string[];
  /**
   * When set, the OIDC `job_workflow_ref` claim must equal this value exactly,
   * pinning exchanges to one workflow file at one ref. `undefined` disables the
   * check.
   */
  requiredWorkflowRef: string | undefined;
  port: number;
  logLevel: LogLevel;
}

type Env = Record<string, string | undefined>;

function fail(message: string): never {
  throw new Error(`Invalid configuration: ${message}`);
}

function resolvePrivateKey(env: Env): string {
  const b64 = env.APP_PRIVATE_KEY_BASE64?.trim();
  if (b64) {
    let decoded: string;
    try {
      decoded = Buffer.from(b64, "base64").toString("utf8");
    } catch {
      return fail("APP_PRIVATE_KEY_BASE64 is not valid base64");
    }
    if (!decoded.includes("-----BEGIN")) {
      fail("APP_PRIVATE_KEY_BASE64 did not decode to a PEM private key");
    }
    return decoded;
  }

  const pem = env.APP_PRIVATE_KEY;
  if (pem && pem.includes("-----BEGIN")) return pem;

  return fail(
    "set APP_PRIVATE_KEY (PEM) or APP_PRIVATE_KEY_BASE64 (base64-encoded PEM)",
  );
}

/** Validate an env bag into a Config, throwing on the first problem. */
export function loadConfig(env: Env = process.env): Config {
  const appId = env.APP_ID?.trim();
  if (!appId) fail("APP_ID is required");
  if (!/^\d+$/.test(appId)) fail("APP_ID must be numeric");

  // Optional. Trimmed to "" so a blank value cleanly falls back to appId and we
  // never sign a JWT with an empty/whitespace `iss`.
  const clientId = env.APP_CLIENT_ID?.trim() ?? "";

  const privateKeyPem = resolvePrivateKey(env);

  const expectedAudience = env.EXPECTED_OIDC_AUDIENCE?.trim();
  if (!expectedAudience) fail("EXPECTED_OIDC_AUDIENCE is required");

  const allowedOwners = (env.ALLOWED_OWNERS ?? "")
    .split(",")
    .map((o) => o.trim())
    .filter((o) => o.length > 0);

  // Optional. `undefined` when unset or blank, which disables workflow pinning.
  const requiredWorkflowRef = env.REQUIRED_WORKFLOW_REF?.trim() || undefined;

  const portRaw = env.PORT?.trim() || "3000";
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    fail(`PORT must be a valid port number (got "${portRaw}")`);
  }

  const logLevelRaw = (env.LOG_LEVEL?.trim() || "info").toLowerCase();
  if (logLevelRaw !== "info" && logLevelRaw !== "debug") {
    fail('LOG_LEVEL must be "info" or "debug"');
  }

  return {
    appId,
    clientId,
    privateKeyPem,
    expectedAudience,
    allowedOwners,
    requiredWorkflowRef,
    port,
    logLevel: logLevelRaw,
  };
}

function loadConfigOrExit(): Config {
  try {
    return loadConfig();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}

export const config: Readonly<Config> = Object.freeze(loadConfigOrExit());

/**
 * The single logging path for the service. Callers must only ever pass
 * non-secret metadata — never the OIDC token, private key, App JWT, or the
 * minted installation token.
 */
export function log(
  level: LogLevel,
  message: string,
  meta?: Record<string, unknown>,
): void {
  if (level === "debug" && config.logLevel !== "debug") return;
  const line = `[${level}] ${message}`;
  if (meta && Object.keys(meta).length > 0) {
    console.log(line, JSON.stringify(meta));
  } else {
    console.log(line);
  }
}
