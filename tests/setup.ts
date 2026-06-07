/**
 * Runs before each test file's module graph is imported, so the `config`
 * singleton in `src/config.ts` finds a valid environment and loads instead of
 * exiting. Values are dummy — the private key is never really parsed because
 * tests mock `jose`.
 */
process.env.APP_ID = "123456";
process.env.APP_PRIVATE_KEY =
  "-----BEGIN PRIVATE KEY-----\nMIIdummytestkeycontents\n-----END PRIVATE KEY-----";
process.env.EXPECTED_OIDC_AUDIENCE = "test-audience";
process.env.ALLOWED_OWNERS = "octocat";
process.env.PORT = "3000";
process.env.LOG_LEVEL = "info";
