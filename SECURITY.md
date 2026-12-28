# Security Policy

## Scope

`@metal-huang/dsh-workspace-split` is a client/host UI plugin for DeepSeek Harness (DSH) that renders live sessions side by side inside DSH Web and Desktop.

- All session transcripts, drafts, and actions stay local to your DSH instance.
- No telemetry, analytics, or external network requests are sent by this plugin.
- Permission approvals and full-access switches reuse DSH's native confirmation flow.

## Supported Versions

Only the latest published version on npm receives security fixes.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities (such as XSS in rendered Markdown/KaTeX, unsafe DOM injection, or permission-prompt bypasses).

Report privately via [GitHub Security Advisories](https://github.com/metal-huang/dsh-workspace-split/security/advisories/new) with affected version, reproduction steps, and expected vs. actual behavior. We aim to respond within 72 hours.
