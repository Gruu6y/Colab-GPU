# AGENTS.md — Engineering Rules for Colab GPU (`agy-colab`)

Read this document before modifying code or workflows in `Gruu6y/Colab-GPU`.

## 1. Core Architectural Invariants

1. **Dual-Visibility MCP Boundary (`agent-tools.ts` vs `app-tools.ts`)**
   - Model-visible tools (`colab_*`) are registered via `server.registerTool(...)` with explicit Zod validation and concise human/agent summaries.
   - Panel-only actions (`app_*`) MUST stay hidden from LLM context via `registerAppTool(..., _meta: { ui: { visibility: ['app'] } })`.
   - Never merge privileged UI actions (such as OAuth start, destructive account deletion, or raw proxy credential edits) into model-visible tools.

2. **Internal Plugin Identifier Stability**
   - Keep `"name": "agy-colab"`, `mcpServers["agy-colab"]`, `APP_URI = 'ui://agy-colab/panel.html'`, and install target `~/.gemini/config/plugins/agy-colab` unchanged across releases so existing user `plugin_data/agy-colab` credentials, leases, and balance batches remain intact on upgrade.

3. **Domain-Locked State Concurrency (`src/server/state/store.ts`)**
   - All read-modify-write mutations on `leases`, `tasks`, `config`, `accounts`, or `ledger` MUST run inside `PluginStore`'s domain locks (`withDomainLock`), never ad-hoc `readFile` -> `writeFile` outside the lock.
   - `claimReadyCard` must remain atomic.

4. **Security, Secret Redaction & Zero `innerHTML`**
   - Scrub proxy credentials (`maskProxyUrl`, `scrubProxyCredentialsFromText`) from every error message, log line, dashboard snapshot, and MCP tool return value.
   - Never log or embed `refresh_token`, `client_secret`, or `proxyToken` into Task Pool fields (`summary`, `statusText`, `steps[].note`) or chat-facing summaries.
   - Keep `src/ui/` 100% free of `dangerouslySetInnerHTML`, `innerHTML`, `outerHTML`, and `insertAdjacentHTML`.
   - Keep Demo mode permanently removed (`Gate 3` enforces zero demo residuals).

5. **Assets & Bundle Budget**
   - `scripts/install-plugin.mjs` copies the entire `assets/` folder into installed plugins and release archives.
   - **Never place large documentation images in `assets/`.** Documentation screenshots, diagrams, and social banners belong strictly in `docs/images/`. Keep `assets/` under `256 KiB` (`assets/logo.svg` only).

## 2. Single Version Source of Truth (`SSOT`)

`package.json` `"version"` is the canonical version source. Whenever bumping the version, synchronize all anchors checked by `npm run version:check`:
- `package.json`
- `package-lock.json` (`version` & `packages[""].version`)
- `plugin.json`
- `src/server/index.ts` (`resolveBootVersion` & `McpServer` info)
- `src/ui/lib/mcp-client.ts` (`new App(...)`)
- `CITATION.cff`
- `CHANGELOG.md` (`## [<version>]`)
- `README.md` & `docs/README.zh-CN.md` (`Version-<version>-` badge)
- `skills/colab-agent-workflow/SKILL.md` (header & `# agy-colab-workflow: v<version>` baseline stamp)

## 3. Mandatory Pre-Commit Verification

Before opening a PR or tagging a release, run:

```bash
npm run version:check
npm run typecheck
npm run build
npm run test:gates
npm test
```

All commands must exit `0` with zero skipped or relaxed assertions.
