# Third-Party Notices / 第三方开源组件声明

**Colab GPU (`agy-colab`)** uses the following permissively licensed open-source runtime and build dependencies (all compatible with `GPL-3.0-only`). All upstream copyright, license, and attribution notices remain intact in their respective installed packages.

## Direct Runtime Dependencies (`dependencies`)

| Package | Version Constraint | License | Upstream Repository / Notes |
| :--- | :--- | :--- | :--- |
| `@modelcontextprotocol/sdk` | `^1.12.1` | MIT | [modelcontextprotocol/typescript-sdk](https://github.com/modelcontextprotocol/typescript-sdk) — Official MCP Stdio server SDK |
| `@modelcontextprotocol/ext-apps` | `^1.0.1` | MIT | [modelcontextprotocol/ext-apps](https://github.com/modelcontextprotocol/ext-apps) — MCP App (`ui://` resource + `app-only` visibility + React host bridge) |
| `undici` | `^7.10.0` | MIT | [nodejs/undici](https://github.com/nodejs/undici) — HTTP/1.1 & `ProxyAgent` transport powering direct routing and the Multi-Exit Proxy Pool |
| `zod` | `^3.24.2` | MIT | [colinhacks/zod](https://github.com/colinhacks/zod) — Schema validation for MCP tool inputs and config payloads |

## Build & UI Toolchain (`devDependencies`)

| Package | Version Constraint | License | Purpose |
| :--- | :--- | :--- | :--- |
| `react` / `react-dom` | `^19.0.0` | MIT | Embedded single-file MCP App console UI (bundled into `dist/ui/index.html`) |
| `vite` / `@vitejs/plugin-react` | `^6.2.0` / `^4.3.4` | MIT | UI bundler |
| `vite-plugin-singlefile` | `^2.0.3` | MIT | Single-HTML MCP App resource packaging (`dist/ui/index.html`) |
| `esbuild` | `^0.25.0` | MIT | Fast ESM server bundler (`dist/server.mjs`) |
| `typescript` | `^5.7.3` | Apache-2.0 | Static type checking (`tsc --noEmit`) |

## Public OAuth Desktop Client Attribution (RFC 8252)

`src/server/colab/auth.ts` includes default client parameters corresponding to Google's public installed desktop OAuth client used by Cloud SDK / CLI tooling so users can authenticate personal Colab accounts via PKCE without creating a Google Cloud Project first. Both `AGY_COLAB_OAUTH_CLIENT_ID` and `AGY_COLAB_OAUTH_CLIENT_SECRET` environment variables can override these defaults with user-supplied credentials at any time.
