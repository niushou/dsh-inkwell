# 许可与出处

本插件自身代码以 MIT 发布（见仓库根 [LICENSE](LICENSE) 与 `package.json` 的 `license` 字段）。
本文件逐项列出**被复用**与**被致敬**的第三方内容及其许可。

---

## 1. 字节级复制的第三方文件（MIT）

### 1.1 oh-story 门禁脚本

- 上游仓库：<https://github.com/zenstory-ai/oh-story-claudecode>
- 上游路径：`skills/story-long-write/scripts/`
  （同名脚本另有副本位于 `skills/story-deslop/`、`skills/story-review/`、`skills/story-short-write/`、`skills/story-import/`）
- 许可：MIT，`Copyright (c) 2025-2026 oh-story-claudecode`（许可原文取自上游 `LICENSE`，核实日期 2027-01-01）
- 本仓库位置：`lib/gates/vendor/`
- 获取方式：从上游仓库脚本目录按字节原样复制；本仓库**不依赖**上游仓库的本地检出即可运行

复制的文件（7 个，均为**字节级原样拷贝**，未做任何修改）：

| 文件 | 字节 | SHA-256 前 16 位 |
|---|---|---|
| `check-ai-patterns.js` | 117739 | `A2CD049F4775DE9F` |
| `check-degeneration.js` | 29108 | `E917B3E4016B4507` |
| `check-outline-contract.js` | 16622 | `C66226203C03C17A` |
| `style-whitelist.js` | 1786 | `B8C24D80976C97BE` |
| `ai-patterns-long.js` | 13985 | `DE101D227D7A6229` |
| `ai-patterns-short.js` | 4948 | `027EFFE905F356CD` |
| `wordcount_core.js` | 23754 | （`check-outline-contract.js` 的运行时依赖） |

> 说明：这三个脚本本身**没有版权头**（只有 shebang 与 `'use strict'`），
> 所以 MIT 声明从上游仓库的 `LICENSE` 文件转录如下。
> `wordcount_core.js` 是 `check-outline-contract.js` 的 `require` 依赖，
> 必须随脚本一起复制，否则 `check-outline-contract` 无法运行。

MIT License

Copyright (c) 2025-2026 oh-story-claudecode

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

### 1.2 story-skills 项目（story CLI）

- 上游仓库：<https://github.com/danjdewhurst/story-skills>
- 许可：MIT，`Copyright (c) 2026 Daniel Dewhurst`（许可原文取自上游 `LICENSE`，核实日期 2027-01-01）
- 本仓库位置：**不打包、不复制**。仅当使用者本机已单独安装该项目时，由其 CLI 可执行文件路径调用（见 `lib/story-cli/`），只读不修改；未安装时相关功能自动降级为不可用并给出提示。

MIT License

Copyright (c) 2026 Daniel Dewhurst

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

### 1.3 sw-story-structure（结构方法论）

- 上游仓库：<https://github.com/jtydhr88/screenwriting-skills>（作者 Terry Jia）
- 上游路径：`skills/sw-story-structure/`（`SKILL.md` + `reference.md`）
- 许可：MIT，`Copyright (c) 2026 Terry Jia`
- 本仓库位置：**不打包、不复制**。角色 prompt 只在必读清单里按「skill 名 + 小节标题」引用，不转录其正文。

MIT License

Copyright (c) 2026 Terry Jia

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

---

## 2. 明确不复用的内容

- **`dsh-meow-memory`**（`Phant0Meow/dsh-meow-memory`）许可为 **MITNC-1.0**（非商业）。
  本插件**没有复制它的任何代码**。仅在设计层面借鉴了三条被业界普遍验证的思路，
  并在 `docs/ARCHITECTURE.md` 中标注来源：
  1. 静态 system prompt 槽位保持文本恒定，以保护 provider 的 KV cache；
  2. 首轮常驻记忆块与每轮关键词触发块分离注入；
  3. 记忆按当前项目锚定，未锚定时只搜全局。
  这些思路同时被 story-skills / oh-story 生态与多篇公开的长上下文工程指南覆盖。

---

## 3. 方法论转述声明

- **不复用** oh-story 的 `story-setup/references/templates/agents/` 七份角色模板原文。
  本插件的 `roles/*.prompt.md` 是**独立撰写**的角色说明：只保留职责、边界、
  输入输出契约与必读章节清单，不搬运其 frontmatter（`tools` / `model` / `maxTurns`）。
- **不复用** 各结构体系（麦基《故事》《对白》《人物》/ 菲尔德银幕三幕范式 / 斯奈德《救猫咪》BS2 十五节拍 / 通用「九节拍」说法（不附会未核实人名）/ 希克斯 / 中国小戏）的原文表述；另注：《故事写作大师班》（The Anatomy of Story）为约翰·特鲁比（John Truby）著作，非麦基著作。
  `lib/gates/inkwell-rules.js` 是**自建判据表**，判据是本项目自己的工程结论。
- **不复用** oh-story 的 41 份题材包与 19 份角色参考库原文。
  角色 prompt 只按路径与标题引用它们（见 `roles/*.prompt.md` 的必读清单）。
- 三个上游项目的**许可证原文**已随本文件完整转录，满足 MIT 的「保留声明」要求。

---

## 4. 本插件自研部分

除 `lib/gates/vendor/` 下的 7 个字节级拷贝文件外，本仓库全部内容为原创：
`lib/`（核心）、`index.js`（宿主接线）、`cordis.patch.yml`、`roles/`、`contracts/`、
`presets/`、`cli/`、`client/`、`docs/`、`test/`。

---

## 5. 第三方 npm 依赖

本仓库**不分发**任何 npm 包：

- **运行时**：全部能力由宿主 DeepSeek Harness 提供（`package.json` 的 `dsh.client.inject` 只声明注入点，不含宿主代码）。
- **开发依赖**（仅构建与测试时安装，不随仓库或安装包分发）：`esbuild@0.28.2`（MIT）、`react@19.3.1`（MIT）、`react-dom@19.3.1`（MIT）。
- **构建产物** `lib/client.js` 由 `npm run build` 生成、不入库；其中 `react` 与 `react/jsx-runtime` 被标记为 external，运行时由宿主提供同一份 React 实例，因此不构成二次分发。

---

## 6. 核实记录

- **2027-01-01**：通过上游仓库 `LICENSE` 原始文件核对 —— `zenstory-ai/oh-story-claudecode` 为 `MIT / Copyright (c) 2025-2026 oh-story-claudecode`，`danjdewhurst/story-skills` 为 `MIT / Copyright (c) 2026 Daniel Dewhurst`，与本文件转录一致。
- `jtydhr88/screenwriting-skills` 的 MIT 许可与作者（Terry Jia）依据其仓库公开说明标注；本仓库不含其代码，故仅作来源引用。
- 若上游后续变更许可，以**上游仓库当前 LICENSE 文件**为准；欢迎提 Issue 指正本文件。
