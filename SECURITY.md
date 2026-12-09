# Security Policy

This plugin handles ChatGPT / Codex access and refresh tokens, so please report
anything that could leak or misuse them privately.

## Reporting

Use GitHub's [private vulnerability reporting](https://github.com/hacksynth/opencode-codex-aeon-auth/security/advisories/new).
Don't open a public issue, and don't include real tokens in the report.
You can expect a reply within a week.

## Supported versions

Only the latest release on `main` gets fixes.

## Handling credentials

- Tokens are stored only by the host (OpenCode's `auth.json`, Magpie's `plugin-auth.json`).
- A borrowed local Codex login (`~/.codex/auth.json`) is read-only: the plugin never spends its refresh token.
- If you think a token leaked, sign out of ChatGPT on all devices to revoke it.
