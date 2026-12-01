# AI Contribution Policy / AI 辅助贡献政策

> **AI tooling is welcome — provided a human author understands, verifies, and stands behind every changed line.**
> **欢迎合理借助 AI 工具提升工程效率，但前提是人类提交者必须通读、实测并对每一行代码独立负责。**

## 1. Mandatory Transparency / 如实披露要求

- All Pull Requests MUST check the AI Assistance Disclosure box in [the PR template](./pull_request_template.md) and state which tools were used and what scope they covered (or write `None`).
- Bug reports summarized or analyzed with AI must still contain real, human-verified versions, reproduction steps, and redacted logs.

## 2. Human Accountability & Verification / 人类负责与本地实测

1. **Line-by-line review**: Read and verify every changed TypeScript, React, workflow, and test line yourself before pushing.
2. **Explain without AI**: During code review, be ready to explain the motivation, locking/concurrency impact, error handling, and test coverage in your own words.
3. **All checks green locally**: Run and verify `npm run version:check`, `npm run typecheck`, `npm run build`, `npm run test:gates`, and `npm test` locally before submitting.

## 3. Submissions Closed Without Merge / 不予合入的提交

- Unverified AI code dumps containing hallucinated APIs, failing tests, or leaked credentials/local paths.
- PRs that relax `tests/gates.test.mjs`, bypass Secret Hygiene checks, re-introduce Demo mode entrypoints, or copy large media assets into `assets/`.
