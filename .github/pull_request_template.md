> **Before Submitting / 提交前确认**: Please read [`.github/CONTRIBUTING.md`](./CONTRIBUTING.md), [`.github/AI_POLICY.md`](./AI_POLICY.md), and [`docs/ROADMAP.md`](../docs/ROADMAP.md). If adding support for a new host harness, link the corresponding Issue!

## Summary / 变更概述
- 

## Related Issue (关联 Issue)
- Closes #

## AI Assistance Disclosure / AI 辅助披露 (Required — see [`.github/AI_POLICY.md`](./AI_POLICY.md))
- [ ] **I have honestly disclosed AI tool usage** (write `None` if unused; otherwise state tool and scope). *(已如实披露 AI 工具使用情况，未用请填 `None`)*:
  - **AI Tool & Scope / 工具与范围**:
- [ ] **Human comprehension & accountability**: I personally read every changed line, understand its concurrency/security implications, and can explain this PR without AI assistance. *(已通读全部变更并能脱离 AI 独立解释)*

## Verification Checklist / 自检清单
- [ ] `npm run version:check`, `npm run typecheck`, `npm run build`, `npm run test:gates`, and `npm test` all pass (`0 fail`)
- [ ] Preserved dual-visibility separation (`agent-tools.ts` vs `app-tools.ts`), domain locks (`PluginStore`), and proxy credential scrubbing
- [ ] Kept `assets/` strictly lightweight (`< 256 KiB`; docs images stay in `docs/images/`) and kept Demo mode permanently absent
- [ ] Zero `innerHTML` / `dangerouslySetInnerHTML`, zero plaintext tokens, proxy passwords, private URLs, or local machine paths
- [ ] Preserved `GPL-3.0-only`, `NOTICE`, and `THIRD_PARTY_NOTICES.md` attribution chains
