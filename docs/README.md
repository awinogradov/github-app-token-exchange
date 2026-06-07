# Documentation

Concept explanations for the GitHub App OIDC token-exchange service.

| Document                                 | What it covers                                                        |
| ---------------------------------------- | -------------------------------------------------------------------- |
| [architecture.md](architecture.md)       | The trust model, the components involved, and the end-to-end flow.   |
| [token-exchange.md](token-exchange.md)   | The `POST /github-app-token-exchange` request lifecycle, step by step. |
| [security.md](security.md)               | Security properties, the trust boundary, and what is never logged.   |
| [configuration.md](configuration.md)     | Environment variable reference and private-key resolution.           |

New here? Read [architecture.md](architecture.md) first for the big picture,
then [token-exchange.md](token-exchange.md) for the request-by-request detail.
