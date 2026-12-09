# Contributing

Thanks for helping. Issues and pull requests are welcome.

## Setup

Node.js 22+ (Bun optional, it is what Magpie runs plugins on).

```bash
git clone https://github.com/hacksynth/opencode-codex-aeon-auth.git
cd opencode-codex-aeon-auth
npm ci            # dev tools only; the plugin has no runtime dependencies
npm test          # node --test
bun test ./test/  # optional, same suite on Bun
npm run lint
```

The test suite mocks Codex Cloud, so it needs no account or token.

## Layout

| Path | What lives there |
| --- | --- |
| `index.mjs` | The plugin: auth methods, Magpie options, usage card, model list, config |
| `opencode.mjs`, `opencode2.mjs` | Entry points for OpenCode 1.x / Magpie and OpenCode 2.x |
| `lib/constants.mjs` | Endpoints, models, effort and speed-tier normalizing |
| `lib/auth.mjs` | Codex logins: JWT parsing, local/Magpie auth import, OAuth refresh |
| `lib/aeon/rpc.mjs` | Backend headers, unary calls, errors, ListModels / rate limits |
| `lib/aeon/threads.mjs` | Prewarm / Resume / Interrupt and the Attach NDJSON reader |
| `lib/aeon/session.mjs` | Standby thread pool and response → thread chains |
| `lib/aeon/tool-calls.mjs` | Replies to a parked turn's tool calls |
| `lib/aeon-client.mjs` | `executeAeonChildStream`, the streamed turn |
| `lib/protocol/*.mjs` | Parsing Responses / Chat / Anthropic requests, tools, history, output shapes |
| `lib/translator.mjs` | `executeProtocolRequest`: one turn into SSE or JSON for each protocol |
| `test/` | `node:test` suites by area, shared mocks in `helpers.mjs` |

## Pull requests

- Keep a PR to one change, with a test for any behaviour change.
- Add a line under `## [Unreleased]` in `CHANGELOG.md` when users would notice.
- Use [Conventional Commits](https://www.conventionalcommits.org/) titles (`fix:`, `feat:`, `refactor:`, `docs:`); PRs are squash-merged.
- Never commit or paste tokens, `auth.json`, account ids or e-mails, including in test fixtures and logs.

## Releasing (maintainers)

1. Move `Unreleased` entries under a new version heading in `CHANGELOG.md` and bump `version` in `package.json`.
2. Merge, then push a tag `vX.Y.Z` on `main`. The Release workflow tests, publishes to npm with provenance (needs the `NPM_TOKEN` secret) and creates the GitHub release.
