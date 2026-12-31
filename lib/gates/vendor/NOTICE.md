# 第三方代码声明（vendor NOTICE）

本目录下的文件**按字节原样复制**自下列上游项目，未做任何修改。请勿在此目录内直接改代码：
需要改动时应在 `lib/gates/` 上层编写适配器，以便随时用上游新版本替换。

| 文件 | 上游仓库 | 上游路径 | 许可 | 版权 |
|---|---|---|---|---|
| `check-ai-patterns.js` | <https://github.com/zenstory-ai/oh-story-claudecode> | `skills/story-long-write/scripts/check-ai-patterns.js` | MIT | Copyright (c) 2025-2026 oh-story-claudecode |
| `check-degeneration.js` | 同上 | `skills/story-long-write/scripts/check-degeneration.js` | MIT | 同上 |
| `check-outline-contract.js` | 同上 | `skills/story-long-write/scripts/check-outline-contract.js` | MIT | 同上 |
| `style-whitelist.js` | 同上 | `skills/story-long-write/scripts/style-whitelist.js` | MIT | 同上 |
| `ai-patterns-long.js` | 同上 | `skills/story-long-write/scripts/ai-patterns-long.js` | MIT | 同上 |
| `ai-patterns-short.js` | 同上 | `skills/story-long-write/scripts/ai-patterns-short.js` | MIT | 同上 |
| `wordcount_core.js` | 同上 | `skills/story-long-write/scripts/wordcount_core.js` | MIT | 同上 |

## 依赖关系

- `check-ai-patterns.js` 依赖 `style-whitelist.js`、`ai-patterns-long.js`、`ai-patterns-short.js`。
- `check-outline-contract.js` 依赖 `wordcount_core.js`。
- `package.json`（`{"type":"commonjs"}`）仅为让这些 CommonJS 脚本在 ESM 包内保持原有模块语义，由本项目添加。

## 许可全文

MIT License 全文与版权行见仓库根 [`LICENSES.md`](../../LICENSES.md) 第 1.1 节
（已随本文件一并转录，满足 MIT「保留版权声明与许可声明」的要求）。

## 上游脚本的已知特性

这些脚本原本是独立 CLI（带 shebang、读取命令行参数、直接 `console.log`）。
本项目只调用其导出函数与规则表，不经过它们的 CLI 入口，因此不会产生额外文件写入。
