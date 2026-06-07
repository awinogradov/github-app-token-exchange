# Configuration

All configuration is via environment variables, loaded and validated once at
startup in `src/config.ts`. If a required variable is missing or malformed the
process prints a clear message and exits non-zero — it never starts in a
half-configured state. A template lives in [`.env.example`](../.env.example).

## Reference

| Variable                 | Required          | Default | Description                                                                 |
| ------------------------ | ----------------- | ------- | --------------------------------------------------------------------------- |
| `APP_ID`                 | yes               | —       | Numeric GitHub App ID. Used as the App JWT `iss` when `APP_CLIENT_ID` is unset. |
| `APP_CLIENT_ID`          | no                | (unset) | App Client ID (e.g. `Iv23li…`). Preferred as the App JWT `iss`; falls back to `APP_ID`. |
| `APP_PRIVATE_KEY`        | one of these two  | —       | PEM contents of the App private key, with real newlines.                    |
| `APP_PRIVATE_KEY_BASE64` | one of these two  | —       | Base64-encoded PEM. **Takes precedence** over `APP_PRIVATE_KEY` when set.   |
| `EXPECTED_OIDC_AUDIENCE` | yes               | —       | Audience the workflow requests for its OIDC token; pinned during verification. Arbitrary string you pick (e.g. `my-bot-github-action`). |
| `ALLOWED_OWNERS`         | no                | (empty) | Comma-separated owners/orgs allowed to exchange. Empty = allow any owner.    |
| `REQUIRED_WORKFLOW_REF`  | no                | (unset) | When set, the OIDC `job_workflow_ref` must equal it **exactly**, pinning one workflow at one ref. |
| `PORT`                   | no                | `3000`  | TCP port to listen on (1–65535).                                            |
| `LOG_LEVEL`              | no                | `info`  | `info` or `debug`.                                                         |

You must set **either** `APP_PRIVATE_KEY` **or** `APP_PRIVATE_KEY_BASE64`. If
neither is present, startup fails.

## Private-key resolution

```
                    ┌──────────────────────────────────┐
                    │ APP_PRIVATE_KEY_BASE64 set?         │
                    └───────────────┬──────────────────┘
                          yes       │       no
                ┌───────────────────┘       └──────────────────┐
                ▼                                               ▼
   ┌─────────────────────────────┐              ┌─────────────────────────────┐
   │ base64-decode it             │              │ APP_PRIVATE_KEY set and       │
   │ → must contain "-----BEGIN"  │              │ contains "-----BEGIN"?        │
   │ else: fail startup           │              └───────────────┬──────────────┘
   └──────────────┬──────────────┘                    yes        │        no
                  │                              ┌───────────────┘        └────────────┐
                  ▼                              ▼                                       ▼
        ┌──────────────────┐         ┌──────────────────┐              ┌─────────────────────────┐
        │ use decoded PEM   │         │ use literal PEM   │              │ fail startup:            │
        └──────────────────┘         └──────────────────┘              │ "set APP_PRIVATE_KEY or  │
                                                                        │  APP_PRIVATE_KEY_BASE64" │
                                                                        └─────────────────────────┘
```

The base64 variant exists for secret stores and CI systems that prefer
single-line values (no embedded newlines to escape). Produce one with:

```bash
base64 -w0 your-app.private-key.pem      # Linux
base64 < your-app.private-key.pem | tr -d '\n'   # macOS
```

## Validation rules

- `APP_ID` must match `^\d+$`.
- `APP_CLIENT_ID` is optional and trimmed; blank/whitespace is treated as unset
  so the App JWT `iss` never becomes empty (it falls back to `APP_ID`).
- The resolved private key must look like PEM (contains a `-----BEGIN` header).
- `EXPECTED_OIDC_AUDIENCE` must be non-empty after trimming.
- `ALLOWED_OWNERS` is split on commas; blank entries are ignored.
- `REQUIRED_WORKFLOW_REF` is optional and trimmed; blank/whitespace disables the
  workflow-ref check.
- `PORT` must parse to an integer in `1..65535`.
- `LOG_LEVEL` must be exactly `info` or `debug`.
