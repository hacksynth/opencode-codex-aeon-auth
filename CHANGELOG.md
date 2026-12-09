# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Fixed
- Magpie: the account's Codex (access-token) rate-limit windows are sent `aside: true`. Aeon turns aren't gated by them, so a used-up weekly window no longer benches a working account.

### Changed
- Split `lib/translator.mjs` into `lib/protocol/*` and `lib/aeon-client.mjs` into `lib/aeon/*`; both entry files still re-export everything they did.
- Tests split by area under `test/`, with shared mocks in `test/helpers.mjs`.

### Added
- Repository infrastructure: lint (ESLint), CONTRIBUTING, SECURITY, issue and PR templates, Dependabot, CODEOWNERS, and a tag-driven npm release workflow with provenance.
- Magpie: per-model speed tiers (`priority` / `ultrafast`) and the Codex site link, like Magpie's built-in Codex subscription (#2).

## [0.1.0]

- First release: Codex Aeon provider for Magpie and OpenCode 1.x / 2.x, bridging OpenAI Responses, Chat Completions and Anthropic Messages to Codex Cloud `aeon_child` threads, with native tool calls, server-side image generation and live quota cards.

[Unreleased]: https://github.com/hacksynth/opencode-codex-aeon-auth/compare/5b14516...HEAD
