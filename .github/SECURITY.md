# Security Policy / 安全政策

Security and credential isolation are core priorities for **Colab GPU (`agy-colab`)**.

## Built-In Security Boundaries / 内建安全边界

1. **Tool Privilege Separation**: Account deletion (`app_account_remove`), OAuth onboarding (`app_oauth_start` / `complete`), raw proxy node edits (`app_set_config`), and destructive runtime stops are locked behind `_meta: { ui: { visibility: ['app'] } }` so LLM prompts cannot invoke them directly.
2. **Credential Scrubbing**: HTTP proxy usernames and passwords are masked (`maskProxyUrl` & `scrubProxyCredentialsFromText`) before appearing in error strings, proxy diagnostic results, logs, or UI responses.
3. **Zero `innerHTML` Attack Surface**: UI components under `src/ui/` render strictly through React Virtual DOM (`0` uses of `dangerouslySetInnerHTML`, `innerHTML`, `outerHTML`, or `insertAdjacentHTML`).
4. **Public Desktop OAuth Transparency (`src/server/colab/auth.ts`)**: Default OAuth configuration uses Google's public Cloud SDK installed desktop client (RFC 8252 non-confidential PKCE client) so users need zero GCP project setup; users can override `AGY_COLAB_OAUTH_CLIENT_ID` and `AGY_COLAB_OAUTH_CLIENT_SECRET` via environment variables.
5. **Local Storage Isolation**: All account tokens, leases, balance ledgers, snoozes, and tasks live solely under `${PLUGIN_DATA}` (`~/.gemini/antigravity/plugin_data/agy-colab`), never committed or uploaded.

## Reporting a Vulnerability / 漏洞披露渠道

Please report security issues **privately** via **GitHub Security Advisories** (`Security` tab -> `Report a vulnerability`) on `Gruu6y/Colab-GPU` rather than opening a public Issue.

请通过 `Gruu6y/Colab-GPU` 仓库的 **GitHub Security Advisories** 私密报告安全漏洞，切勿在公开 Issue 中直接披露未修复漏洞细节、个人 OAuth Refresh Token 或代理账号密码。
