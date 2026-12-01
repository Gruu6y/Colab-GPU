# Contributing to Colab GPU (`agy-colab`) / 贡献指南

> Before editing code or opening a PR, please read **[`.github/ARCHITECTURE.md`](./ARCHITECTURE.md)**, **[`.github/AI_POLICY.md`](./AI_POLICY.md)**, **[`docs/ROADMAP.md`](../docs/ROADMAP.md)**, and **[`AGENTS.md`](../AGENTS.md)**.

Thank you for contributing code, reproducible bug reports, harness adapters, and fixes to **Colab GPU (`agy-colab`)**!
感谢你为 **Colab GPU** 贡献代码、问题定位、新宿主适配或文档改进！

## Environment Requirements / 环境要求

- **Node.js >= 22.0.0** (matching CI matrix across Ubuntu, Windows, and macOS).

## Community Collaboration Rules / 协作规范

### 1. Requesting a New Host Harness / 申请支持其他 Harness
- Currently `v1.0.0` supports **Google Antigravity** first.
- Need Claude Code, Cursor, Codex, Windsurf, Cline, Zed, or another MCP host? Open a **[Harness Request Issue](./ISSUE_TEMPLATE/harness_request.yml)** (or propose a PR referencing that Issue) and we will prioritize support right away!
- 目前插件暂时只支持 Antigravity，只要在 Issue 区提出你的目标 Harness，我们会立刻补充支持。

### 2. Issue First for Large Changes (`> 3` Files)
- For new features or multi-file refactors touching **> 3 files**, please open an Issue or Discussion first to align on scope, MCP tool schema impacts, and backwards compatibility for `plugin_data/agy-colab`.

### 3. Dual-Gate PR Review / PR 双闸门审查
1. **Product & Scope Gate**: Aligns with [`docs/ROADMAP.md`](../docs/ROADMAP.md), preserves existing user `plugin_data/agy-colab`, and keeps Demo mode permanently removed.
2. **Code, Security & Gate Compliance**: Preserves strict dual-visibility separation (`agent-tools.ts` vs `app-tools.ts`), domain locks in `PluginStore`, proxy credential scrubbing, zero `innerHTML`, and passes all tests + gates cleanly.

### 4. AI Disclosure & Human Accountability
- AI-assisted PRs are welcome under **[`.github/AI_POLICY.md`](./AI_POLICY.md)**: disclose the AI tools and scope in the PR template, review every changed line yourself, and be prepared to explain your patch without AI assistance.

### 5. Local Verification Before Opening a PR

```bash
npm run version:check
npm run typecheck
npm run build
npm run test:gates
npm test
```
