# Vael i18n Terminology Glossary

This glossary defines canonical terminology across localized catalogs in `packages/i18n/src/locales/`.

## General Principles

1. **Brand Interpolation**: Never hardcode product or binary names (`Vael`, `vael`, `vaeld`, `vael-node`). Always use `{brand}`, `{cli}`, `{daemonBin}`, and `{nodeBin}`.
2. **Engineering Terms in `zh-CN`**: Preserve high-frequency engineering nouns in idiomatic English with standard spacing around Latin words inside Chinese sentences (e.g. `连接到本地 Hub`, `新建 Worktree`, `默认 Diff 布局`).
3. **Never Localize**: Wire event names (`decision.requested`), SQLite column/enum values, `VaelErrorCode`, MCP tool names, structured `pino` logs, and LLM system prompts.
4. **ICU MessageFormat**: Always use ICU `{count, plural, ...}` for counts rather than concatenating singular/plural suffixes in code.

## Canonical Term Map (`en` -> `zh-CN`)

| English Term                | `zh-CN` Translation         | Notes                                                                          |
| --------------------------- | --------------------------- | ------------------------------------------------------------------------------ |
| Hub                         | Hub                         | Keep English                                                                   |
| Node / Machine              | Node / 机器                 | Use `Node` in technical/protocol context, `机器` in fleet overview             |
| Worktree                    | Worktree                    | Keep English                                                                   |
| Agent                       | Agent                       | Keep English                                                                   |
| Lead / Worker               | Lead / Worker               | Keep English for orchestrator roles                                            |
| Preset / Profile            | Preset                      | Keep English                                                                   |
| Diff                        | Diff                        | Keep English                                                                   |
| Prompt                      | Prompt                      | Keep English                                                                   |
| Review                      | Review                      | Keep English                                                                   |
| Counsel                     | Counsel                     | Keep English (e.g. `Counsel 多模型会诊` on first mention, `Counsel` elsewhere) |
| Provider                    | Provider                    | Keep English                                                                   |
| ACP / MCP / CLI / TLS / PWA | ACP / MCP / CLI / TLS / PWA | Keep English acronyms                                                          |
| Orchestrator                | 编排器                      | Localized                                                                      |
| Task                        | 任务                        | Localized                                                                      |
| Run                         | 运行                        | Localized                                                                      |
| Turn                        | 轮次                        | Localized                                                                      |
| Decision                    | 决策                        | Localized                                                                      |
| Approval                    | 审批                        | Localized                                                                      |
| Steer                       | 插话引导 / 引导             | Localized                                                                      |
| Rewind                      | 回溯                        | Localized                                                                      |
| Triage                      | 待办分诊 / 待处理           | Localized                                                                      |
| Fleet                       | 集群                        | Localized                                                                      |
| Workspace                   | 工作区                      | Localized                                                                      |
| Repository                  | 仓库                        | Localized                                                                      |
| Side panel / Inspector      | 侧边面板 / 检查器           | Localized                                                                      |
| Snapshot                    | 快照                        | Localized                                                                      |
| Handoff                     | 交接                        | Localized                                                                      |
| Pairing code                | 配对码                      | Localized                                                                      |
