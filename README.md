# 墨井 · 弧光（InkWell Arc）

> **把「这场戏到底成不成立」变成可执行的判定，把「整本书怎么走」变成英雄之旅的骨架。**
> 面向 [**DeepSeek Harness（DSH）**](https://github.com/deepseek-ai/deepseek-harness) 的长篇小说创作流水线插件：
> 单一判定链 × 麦基式场景判据 × 英雄之旅结构骨架 × 主编与七专职角色协作。

[![License: MIT](https://img.shields.io/badge/License-MIT-2f6f4f.svg)](LICENSE)
[![CI](https://github.com/niushou/dsh-inkwell/actions/workflows/ci.yml/badge.svg)](https://github.com/niushou/dsh-inkwell/actions/workflows/ci.yml)
[![Node](https://img.shields.io/badge/Node-%E2%89%A522-3c873a.svg)](package.json)
[![Tests](https://img.shields.io/badge/tests-347%20passed-2f6f4f.svg)](CONTRIBUTING.md)
[![Version](https://img.shields.io/badge/version-0.2.1-555.svg)](package.json)

---

## 目录

- [为什么叫「墨井 · 弧光」](#为什么叫墨井--弧光)
- [它解决什么问题](#它解决什么问题)
- [功能特性](#功能特性)
- [演示](#演示)
- [工作原理](#工作原理)
- [安装](#安装)
- [快速开始](#快速开始)
- [使用说明](#使用说明)
- [配置](#配置)
- [项目结构](#项目结构)
- [常见问题](#常见问题)
- [贡献](#贡献)
- [开源协议与第三方](#开源协议与第三方)
- [致谢与方法论出处](#致谢与方法论出处)

---

## 为什么叫「墨井 · 弧光」

**墨井**是底座：井是**唯一水源**，对应本项目的核心立场——一本书只能有一个真相源（story 项目文件），
记忆、索引、派生镜像都只是从井里打水的桶，不能反过来说自己也是井。

**弧光**（Arc）是方法论：它同时指两件事——

| 弧 | 出处 | 在本项目里的落点 |
|---|---|---|
| **人物弧光** | 罗伯特·麦基《故事》对「人物揭示」与「压力下的选择」的论述 | 每章提交前必须回答：这一场里人物做了什么**不可逆的选择**、付出了什么代价、与上一场相比偏移了多少 |
| **故事弧** | 英雄之旅的「启程—启蒙—回归」单一弧线 | 12 阶段阶段卡是细纲的**必填契约**，结构体检按覆盖度打分，跳阶受阈值约束 |

所以这个插件不是「帮你多写点字」的续写器，而是**判定优先的写稿流水线**：
先证明这场戏站得住，再允许它进入书稿。

> 三句设计立场：
> 1. **判定先于文采**——文风可以商量，结构塌了不能发；
> 2. **真相源唯一**——模型可以建议，不能自我放行；
> 3. **作者是唯一放行者**——`ack` 只认人，不认模型。

---

## 它解决什么问题

| 长篇小说创作的真实痛点 | 本项目的做法 |
|---|---|
| 模型越写越顺、越写越水，读起来「像 AI」但说不出哪里不对 | **12 步判定链**：细纲契约、结构覆盖、硬退化、AI 腔句式、文风、角色口吻雷同、隐藏实体、命名冲突、字数、依赖闭合、连续性、伏笔公平性，逐项给 `pass / review / block` |
| 前三章惊艳，二十章后人物走形、伏笔失踪 | **账本 + 依赖闭合 + 伏笔公平性**：必写场景、线索回收、角色状态都在提交时被机械核对 |
| 改了第 7 章，第 3 章的事实就悄悄错了 | **连续性合同**：跨章事实以账本为真相源交叉核验，冲突直接进 findings |
| 多角色协作时，谁都能改真相源，责任无法追溯 | **候选稿 → 作者放行 → 受控提交**：模型只能产出 `awaiting_author` 候选，`ack` 必须由作者签发并绑定候选 SHA256 |
| 换个会话/压缩上下文后「忘了写到哪」 | **记忆层 + `/inkwell-resume`**：记忆是索引不是真相，恢复时以账本与文件为准 |
| 想返修旧章，却找不到「哪一章最该改」 | **成书阅读 + 已完成章节管理**：阅读进度、最后阅读时间、导出 Markdown，按章定位再改 |

---

## 功能特性

### 1. 单一判定链（12 步，一个 verdict）

`lib/gates/chain.js` 决定「这章能不能发」，顺序固定、结果可复现：

| # | 步骤 | 判什么 |
|---|---|---|
| 1 | `outline` | 细纲契约（阶段卡、必写场景、字数区间声明） |
| 2 | `structure` | 英雄之旅结构层覆盖与跳阶 |
| 3 | `degeneration` | 硬退化（复读、跑题、空转） |
| 4 | `ai-patterns` | AI 腔高危句式（长篇/短篇两套阈值） |
| 5 | `prose` | 文风 lint（可配置白名单豁免） |
| 6 | `voices` | 角色口吻雷同度 |
| 7 | `mentions` | 隐藏实体（该出现没出现 / 不该出现出现） |
| 8 | `names` | 命名冲突与前后不一致 |
| 9 | `word-count` | 字数区间容差 |
| 10 | `dependency` | 依赖闭合（必写场景是否真的落地） |
| 11 | `continuity` | 连续性合同（跨章事实、状态、时间线） |
| 12 | `clues` | 伏笔公平性（埋了要回收、回收要有铺垫） |

判定只有三种出口：`pass`、`review`（需作者裁决）、`block`（禁止提交）。
放行不是「忽略门禁」，而是作者对**具体规则 + 具体候选稿 SHA** 签发有期限的凭据。

### 2. 英雄之旅结构骨架（12 阶段）

平凡世界 → 冒险的召唤 → 拒绝召唤 → 遇见导师 → 跨越第一道门槛 → 考验、盟友与敌人 →
接近最深的洞穴 → 磨难 → 报酬 → 归途 → 复活 → 携灵药归来。

阶段卡写在细纲 front matter 里，是**可机检契约**而不是口头约定：
未声明、重复、跳阶过多都会被结构层拦下（`heroMaxStageJump` 可调）。

### 3. 八个专职角色（主编 + 七专职）

| 角色 | preset id | 职责 | 写入范围 |
|---|---|---|---|
| 墨井·主编 | `inkwell-chief` | 统筹编排、按受控流程推进整章 | `墨井/audit`、`.inkwell/work`、`.inkwell/staging` |
| 墨井·架构师 | `inkwell-architect` | 阶段卡细纲与设定 | `大纲`、`设定`、暂存区 |
| 墨井·人物设计师 | `inkwell-characterizer` | 角色卡与人物弧光 | `characters`、`设定/角色`、暂存区 |
| 墨井·资料考据员 | `inkwell-scout` | 资料与考据（默认不联网） | `参考资料`、`.inkwell/work/scout` |
| 墨井·叙事写手 | `inkwell-writer` | 正文执笔（只写草稿） | `.inkwell/staging`、`.inkwell/work/writer` |
| 墨井·一致性审校 | `inkwell-continuity` | 连续性交叉核验（只读正文+账本） | 仅自身工作区 |
| 墨井·文风审校 | `inkwell-lint` | 文风 / AI 腔 / 结构审校 | 仅自身工作区 |
| 墨井·账本管理员 | `inkwell-keeper` | 账本来源与一致性核对 | `账本`、`追踪`、`墨井/*` |

角色策略是**单一事实源**（`lib/core/role-policy.js` + `presets/presets.yml`），
`npm run check:roles` 会校验 prompt、白名单与工具集三者没有漂移。

### 4. 候选稿与作者放行（不自我放行）

```
写手草稿 → submit_chapter → 候选稿(.inkwell/candidates/, awaiting_author)
        → 门禁 12 步 → 作者 ack（规则 + 候选 SHA + 有效期）
        → /inkwell-commit → 生效稿 + 账本事务 + 派生镜像 + 记忆抽取
```

- 模型可以**提交**候选，但**永远不能**签发 `ack`；
- 提交事务带 `revision` CAS，冲突不静默覆盖，失败可回滚；
- `acks.json` 损坏时 ack 与 commit 一起 fail-closed。

### 5. 账本、派生镜像与伏笔

账本记录事实与状态，派生镜像（`追踪/`）由账本生成并可对账；
`/inkwell-ledger` 查 revision、delta 与镜像一致性，`/inkwell-clues` 看待回收伏笔。

### 6. 记忆层：索引不是真相

三层记忆（宪法常驻 / 首轮常驻块 / 关键词触发块），并刻意保持静态 system prompt 文本恒定以保护
provider 的 KV cache。记忆提案必须由**作者裁决**才会写入，模型只能提提案。

### 7. 浏览器工作台（7 页）

左侧「墨井工作台」：**总览 / 章节流水线 / 成书阅读 / 结构与设定 / 账本·记忆 / 角色与委派 / 方案对话**；
右侧「墨井创作助手」、会话标题栏按钮、设置页「墨井」分区、13 个工具结果卡片。
浏览器不接触文件系统，全部数据经 `/inkwell --ui` 信封通道，项目根由服务端按会话解析。

### 8. 成书阅读与内容导出（v0.2.1 新增）

- **连贯阅读**：生效稿与待裁决候选稿统一进阅读器，侧栏目录 + 章节下拉 + 上一章/下一章；
- **进度实时保存**：滚动位置、章节、最后阅读时间写入项目内 `.inkwell/reading/state.json`，换会话/刷新自动恢复；
- **显示自定义**：字体（宋体/黑体/楷体）、字号、行高、主题（浅色/护眼/深色）、版心宽度；
- **已完成章节管理**：专属列表分组展示「已完成（生效稿）」与「待裁决候选稿」，标注完成状态、阅读进度、
  最后阅读时间，支持搜索、筛选、批量标记已读/未读、批量导出、查看源文件、一键填入修订指令；
- **Markdown 导出**：整本 / 所选章节 / 当前章，逐章读取并显示真实进度；正文原样保留、章节结构不重复、
  不写出 front matter，提供下载、重新下载与复制全文。

> 导出格式目前**仅 Markdown**（按设计决策），不产出 TXT/HTML/EPUB/DOCX。

### 9. 安全不变量（硬约束，非建议）

1. 唯一真相源是 story 项目文件；记忆层只做索引；
2. 模型不能自我放行——放行只认作者通道；
3. 所有路径先解析真实路径并校验越界，符号链接一律拒绝；
4. 所有写入原子化 + 版本 CAS，冲突不静默覆盖；
5. 浏览器不碰 `fs`，不接受客户端传入项目根；
6. 外部 CLI 调用前做能力探测，不可用即降级，不伪造成功。

---

## 演示

> 截图来自自测用的示例书《墨井示例书》：新开书、只建了第 1 章细纲、还没做过账本提交。因此「结构与设定」显示阶段覆盖 1/12、「账本·记忆」显示镜像待生成——这是**新书空态**，不是故障态。


### 总览：一眼看清这本书现在能不能发

![总览](docs/assets/01-overview.png)

### 章节流水线：教材包 → 门禁自检 → 提交候选 → 作者放行 → 受控提交

![章节流水线](docs/assets/02-pipeline.png)

### 成书阅读：连贯读、自动记进度、字体与主题自定义

![阅读器](docs/assets/03-reading-reader.png)

### 已完成章节管理：状态、进度、最后阅读时间，一批次批量操作

![已完成章节](docs/assets/04-reading-library.png)

### 内容导出：整本 / 所选 / 当前章，逐章进度 + 下载入口

![导出](docs/assets/05-reading-export.png)

### 结构与设定：12 阶段覆盖、阶段卡表、受限目录浏览与预览

![结构与设定](docs/assets/06-structure.png)

### 角色与委派：八角色策略卡与主编委派矩阵

![角色与委派](docs/assets/07-roles.png)

### 账本 · 记忆：revision、镜像对账、伏笔看板、记忆提案裁决

![账本与记忆](docs/assets/08-ledger.png)

---

## 工作原理

```
作者（唯一放行者）
   │
   ├─ /inkwell-init ────────────► story 项目骨架（story.md、大纲/、设定/、chapters/、墨井/、.inkwell/）
   │
   ├─ /inkwell-write N ─────────► 写前闸（细纲/账本/伏笔）→ 装配本章任务包（预算内）
   │                                   │
   │                                   ├─► 架构师：阶段卡细纲（inkwell_submit_outline）
   │                                   ├─► 人物设计师：角色卡（inkwell_submit_setting）
   │                                   ├─► 写手：正文草稿（.inkwell/staging/）
   │                                   └─► 审校：文风 / 一致性回执（inkwell_review_submit）
   │
   ├─ /inkwell-review ──────────► submit_chapter → 候选稿（awaiting_author）
   │                                   │
   │                                   └─► 12 步门禁 → pass / review / block
   │
   ├─ /inkwell-ack ─────────────► 作者签发凭据（规则 + 候选 SHA256 + 有效期）
   │
   └─ /inkwell-commit ──────────► 晋升生效稿 + 账本事务 + 派生镜像 + 记忆抽取 + 审计
```

关键点：
- **门禁与放行分离**：拦得住的交给机器，放不放交给作者；
- **候选区强制**：任何正文都不能绕过 `.inkwell/candidates/` 直接落进 `chapters/`；
- **可复现判定**：同一输入 + 同一配置 → 同一 verdict，便于回归与追责。

---

## 安装

### 前置条件

- **Node.js ≥ 22**（CLI 与构建需要）
- 一个可加载插件的 [**DeepSeek Harness**](https://github.com/deepseek-ai/deepseek-harness) 宿主（桌面版或 CLI）
- 可选：本机已安装 [story CLI](https://github.com/danjdewhurst/story-skills)，用于 `init` 时补齐骨架（未安装会自动降级）

### 方式 A：桌面版界面安装（推荐给写作者）

1. `npm install && npm run build && npm pack` 得到 `dsh-inkwell-0.2.1.tgz`（或直接用仓库目录）；
2. 打开 DSH Desktop → **Plugins** 面板 → 从本地安装 → 选择 `.tgz` 或插件目录；
3. 重启或重载插件，左侧栏出现「墨井工作台」。

### 方式 B：宿主 CLI 安装

```bash
# 用桌面版自带 CLI 时请写它的绝对路径
dsh plugin --profile desktop add ./dsh-inkwell-0.2.1.tgz
dsh plugin --profile desktop list      # 应看到 dsh-inkwell@0.2.1
```

### 方式 C：源码开发态装载

```bash
git clone https://github.com/niushou/dsh-inkwell.git
cd dsh-inkwell
npm install            # 自动执行 prepare，生成 lib/client.js
npm run verify         # 产物契约自检
dsh plugin --profile desktop add .
```

> `lib/client.js` 是构建产物、不入库；从 git 安装时由 `prepare` 自动生成。

### 装完自检

新开一个会话，在 preset 选择器里选 **「墨井·主编」**（`id: inkwell-chief`），然后：

```
/inkwell-doctor
```

健康即 `pass`。界面不显示假 0：未知值一律显示 `—`。

---

## 快速开始

```bash
# 1) 开书（也可在会话里用 /inkwell-init）
node cli/inkwell.mjs init --title '我的书名' --dir 'D:\书稿\我的书名'

# 2) 写第 1 章（会话内）
/inkwell-write 1

# 3) 审校并产出候选稿
/inkwell-review

# 4) 作者放行（必须给理由，绑定候选 SHA256）
/inkwell-ack

# 5) 受控提交
/inkwell-commit
```

日常循环就是 2→5。返修旧章：回到 `chapters/chapter-NN.md` 的候选流程重新走一遍，
或用工作台「成书阅读 → 已完成章节」定位到最该改的那一章。

---

## 使用说明

### 14 个斜杠命令（作者入口）

| 命令 | 用途 |
|---|---|
| `/inkwell` | 总入口：当前作品、账本修订号、待裁决候选概览 |
| `/inkwell-doctor` | 体检（等价 `inkwell_doctor` / CLI `doctor`） |
| `/inkwell-structure` | 全书英雄之旅结构体检（只读） |
| `/inkwell-init` | 开书：建立 story 项目骨架与墨井目录 |
| `/inkwell-write N` | 写第 N 章：写前闸 + 装配任务包 |
| `/inkwell-review` | 跑统一门禁 + 所附审校回执 → 候选区待裁决 |
| `/inkwell-ledger` | 账本修订号、delta、派生镜像一致性 |
| `/inkwell-clues` | 本章伏笔看板与待回收线索 |
| `/inkwell-memory` | 按角色投影的只读记忆检索 |
| `/inkwell-resume` | 跨会话恢复最近运行、待裁决候选与下一步 |
| `/inkwell-ack` | **作者本人**签发放行凭据（理由必填，绑定候选 SHA256） |
| `/inkwell-commit` | **作者本人**晋升已放行候选并执行账本提交事务 |
| `/inkwell-cancel` | 取消派单租约（按章号 / runId / `--all`） |
| `/inkwell-runs` | 查看活跃派单租约与最近委派留痕 |

### 13 个模型工具（模型入口）

| 分组 | 工具 |
|---|---|
| 观测 | `inkwell_doctor`、`inkwell_context_pack`、`inkwell_gate_check`、`inkwell_structure_report` |
| 受控提交 | `inkwell_submit_chapter`、`inkwell_submit_outline`、`inkwell_submit_setting` |
| 记忆与决策 | `inkwell_memory_search`、`inkwell_memory_propose`、`inkwell_decision_record` |
| 编排与回执 | `inkwell_run_chapter`、`inkwell_review_submit` |
| 账本提交 | `inkwell_chapter_commit`（仅获授权角色，仍受门禁与 CAS 约束） |

> 模型工具表里**没有** `ack`。这是刻意的：放行只能由人做。

### CLI 子命令（终端 / CI）

| 子命令 | 用途 |
|---|---|
| `doctor [--project <root>] [--json]` | 体检（不健康退出码 1） |
| `gate --file <正文> [--json]` | 门禁自检（`pass=0`、`review=2`、`block=1`） |
| `structure [--required=true\|false]` | 结构体检（只读） |
| `config [--profile loose\|standard\|enforced]` | 查看 / 切换结构档 |
| `memory search --query <文本>` / `memory write --file <json>` | 记忆检索与写入 |
| `init --title <书名> [--dir <目录>]` | 开书 |
| `ack --rule <编号> --chapter <章号> --reason "<理由>" --sha256 <64hex>` | 作者显式放行 |
| `promote --candidate <candidateId>` | 放行后晋升候选稿 |

> CLI **没有** `commit` 子命令：完整提交事务只在会话内由作者 `/inkwell-commit`
> 或获授权的 `inkwell_chapter_commit` 执行。shell 守卫会拦截模型经 shell 调用
> `ack / promote / commit / init / config` 的任何尝试。

### 工作台七页

| 页面 | 你能做什么 |
|---|---|
| 总览 | 体检结论、配置摘要、待放行候选、最近运行、损坏告警 |
| 章节流水线 | 五步推进；逐步门禁状态与 findings；ack/commit 结果与回滚 |
| **成书阅读** | 阅读器 / 已完成章节 / 导出 三个子视图 |
| 结构与设定 | 12 阶段覆盖、阶段卡表、受限目录浏览与分页预览、让 AI 修订（只填输入框不发送） |
| 账本·记忆 | revision 与镜像对账、伏笔与时间线、审计、记忆提案批准/驳回 |
| 角色与委派 | 八角色策略卡、主编派单矩阵、子代理列表 |
| 方案对话 | 方案级讨论与决策留痕 |

### 典型返修流程

1. 打开「成书阅读 → 已完成章节」，按「阅读进度 < 100%」或「有待裁决修订」筛选；
2. 点章名进阅读器，读完即自动记录进度与时间；
3. 需要外部编辑时点「查看源文件」跳到结构与设定并自动预览该文件；
4. 要模型改稿：点「修订」把受控 prompt 填入会话输入框（不会自动发送）；
5. 改完重新走 `/inkwell-review` → `/inkwell-ack` → `/inkwell-commit`；
6. 需要整本交付：进「导出」选「整本书（已完成生效稿）」，导出 Markdown。

---

## 配置

配置是**三层覆盖**，优先级从低到高：

```
代码默认（DEFAULT_PROFILE = loose）
  └─ 项目配置 墨井/config.json
        └─ 命令 / 工作台切换（--profile、设置页表单）
```

### 三档结构口径

| 档位 | `heroJourneyRequired` | `outlineContractStrict` | 适用 |
|---|---|---|---|
| `loose`（代码默认） | `false` | `false` | 已有书稿零迁移接入 |
| `standard`（`init` 新书默认） | `true` | `false`（blocking 降为 `review_required`） | 正常连载 |
| `enforced` | `true` | `true` | 严格契约、团队协作 |

### 可在界面编辑的字段（16 个）

- 布尔：`strict`、`outlineContractStrict`、`heroJourneyRequired`、`scoutWebEnabled`
- 枚举：`collaborationMode` ∈ `ai-draft | co-write | author-draft`
- 数字：`taskPackBudgetTokens`（500–200000）、`maxParallel`（1–8）、`ackTtlHours`（1–8760）、
  `heroMaxStageJump`（1–12）、`memoryBudgetBytes`（256–1048576）、`activeClueLimit`（0–500）、
  `priorChapterTailChars`（0–20000）、`triggerBlockTopK`（0–50）、`triggerBlockBytes`（0–65536）、
  `residentBlockBytes`（0–65536）、`wordCountTolerance`（0–0.5，非整数）

**不可在界面改**：`root`、`proseDir`、`maxDepth`、`cliAutoDetect`、`requireFullCoverage`
（涉及项目根与安全边界，只能手工编辑并在保存时做 CAS 校验）。

### 示例 `墨井/config.json`

```json
{
  "profile": "standard",
  "strict": true,
  "heroJourneyRequired": true,
  "outlineContractStrict": false,
  "collaborationMode": "co-write",
  "taskPackBudgetTokens": 12000,
  "maxParallel": 2,
  "ackTtlHours": 168,
  "heroMaxStageJump": 2,
  "wordCountTolerance": 0.15
}
```

保存走 `expectedSha256` CAS：文件被外部改动时返回 `CONFIG_CONFLICT`，界面保留你的草稿并提示重新读取，
**不会**覆盖磁盘。

---

## 项目结构

```
dsh-inkwell/
├── index.js                 # 宿主接线：13 模型工具、14 斜杠命令、宪法、pre-execute/guard 钩子
├── cordis.patch.yml         # 插件 bundle patch
├── lib/
│   ├── gates/               # 唯一判定链（12 步）+ 自建判据表
│   │   └── vendor/          # 第三方字节级拷贝（含 NOTICE.md 逐文件声明）
│   ├── ledger/              # 账本、候选稿、提交事务、派生镜像
│   ├── memory/              # 记忆层与提案裁决
│   ├── orchestrator/        # 派单、契约注入、回执校验
│   ├── reading/             # 成书阅读：状态文件、章节聚合、候选稿读取
│   ├── story/               # 英雄之旅阶段、细纲解析
│   ├── story-cli/           # 外部 story CLI 能力探测与调用（可选依赖）
│   ├── ui/                  # /inkwell --ui 桥接后端（op 表）
│   └── core/                # 路径安全、原子写、错误码、角色策略、体检
├── client/                  # 浏览器工作台（零运行时依赖，仅 --dsw-* 令牌）
│   ├── logic/               #   纯逻辑：bridge / nav / paths / state / reading …
│   └── ui/                  #   Workbench / 7 页 / 阅读器 / 助手 / 设置 / 工具卡
├── roles/                   # 8 个角色 prompt
├── contracts/               # 子代理回执与契约定义
├── presets/presets.yml      # preset 与角色策略
├── cli/inkwell.mjs          # 作者终端 CLI
├── scripts/                 # 构建、产物校验、角色策略同步、基线比对
├── docs/                    # ARCHITECTURE / INSTALL / UI / COMPAT / 报告
├── test/                    # 347 项测试 + 基线 + 迁移
├── references/              # 英雄之旅等参考笔记
├── LICENSES.md              # 第三方许可聚合（含 MIT 全文转录）
├── SECURITY.md
└── CONTRIBUTING.md
```

书稿项目侧（`init` 生成，**不属于**本仓库）：

```
我的书名/
├── story.md                 # 书名、题材、控制性理念
├── 大纲/ 设定/ characters/ chapters/ plot/ continuity/ 参考资料/
├── 墨井/                    # config.json、audit/、memory/、ledger/
└── .inkwell/                # staging/（草稿）、candidates/（候选稿）、work/（角色工作区）、reading/（阅读状态）
```

---

## 常见问题

**Q1：必须联网或必须接付费模型吗？**
不需要联网：资料考据员默认离线（`scoutWebEnabled=false`）。模型由宿主提供，你自己决定接哪个 provider；
本项目不含任何 API Key，也不读取密钥。

**Q2：支持哪些 DSH 宿主版本？**
已在 **0.3.0-rc.4 / 0.3.0-rc.5 / 0.4.0-rc.1 / 0.4.0-rc.2** 上验收。子代理结构化回执按**运行时能力探测**自适应，
不按版本号硬编码；细节见 [`docs/COMPAT.md`](docs/COMPAT.md)。

**Q3：为什么模型不能自己 `ack`？**
这是本项目的核心不变量。模型能把稿子做到「可提交」，但不能决定「可发布」。
`ack` 由作者签发，绑定规则编号、章号、候选稿 SHA256 与有效期；`acks.json` 损坏时 ack/commit 一起 fail-closed。

**Q4：门禁一直 `block` 怎么办？**
看 findings 里的 `ruleId` 与 `fix`，常见原因是「必写场景没落地」（`INK-DEP-001`）或「伏笔未回收」。
补完正文后用 `/inkwell-write N` 重新装配再提交；不要试图改门禁规则绕过。

**Q5：我已有几十章存稿，能直接接入吗？**
能。`init` 只补缺失骨架、从不覆盖已有文件；代码默认档是 `loose`（两个结构开关均 `false`），
接入不要求你先补阶段卡。想收紧时再逐档切到 `standard` / `enforced`。

**Q6：记忆层会不会替代账本？**
不会。记忆是**索引**，冲突时一律以账本与项目文件为准；记忆提案必须由作者裁决才写入。

**Q7：工作台空白 / 左侧没有「墨井工作台」？**
先确认 `lib/client.js` 存在（从源码安装请跑 `npm install` 或 `npm run build`），再跑 `npm run verify`。
若仍空白，看宿主控制台是否报模块加载失败，并确认 `package.json` 的 `dsh.client.inject` 未被裁剪。

**Q8：细纲的阶段卡要写英文 id 还是中文名？**
front matter 用英文阶段 id（`ordinary_world` … `return_with_the_elixir`），界面与报告显示中文名，两者一一对应。

**Q9：导出的文件格式有哪些？**
目前**只有 Markdown（`.md`）**。正文原样保留、章节结构不重复、不写出 front matter；
需要 ePub/PDF 请在自己侧转换（欢迎提 Issue 讨论，但不会默认扩大格式面）。

**Q10：数据都存在哪里？会上传吗？**
全部在你自己项目目录内（`墨井/`、`.inkwell/`、`chapters/` 等），本插件不做任何外发。
阅读进度与显示偏好存 `.inkwell/reading/state.json`。

**Q11：可以商用吗？**
可以。本项目 MIT；`lib/gates/vendor/` 下 7 个第三方脚本亦为 MIT（版权归上游），
详见 [LICENSES.md](LICENSES.md) 与 [`lib/gates/vendor/NOTICE.md`](lib/gates/vendor/NOTICE.md)。

---

## 贡献

欢迎 Issue 与 PR。请先读 [CONTRIBUTING.md](CONTRIBUTING.md)，其中明确了：

- 环境与构建（`npm run build` / `npm run verify` / `npm run check:roles`）
- **测试基线 + 迁移**机制：改受保护用例必须在 `test/test-migrations.json` 登记理由，
  禁止删断言、放宽阈值、跳过用例来「变绿」
- 六条安全不变量（真相源唯一、作者放行、路径校验、原子写 CAS、浏览器不碰 fs、不伪造成功）

安全漏洞请走 [SECURITY.md](SECURITY.md) 的私下渠道，不要在公开 Issue 里贴密钥或完整书稿。

## 项目状态

- 版本：`0.2.1`；测试：**347 passed / 0 failed / 0 filtered**
- 浏览器产物契约校验、角色策略同步检查均通过
- **已知限制**：记忆检索是子串匹配（非向量检索）；工作台正文文案目前为中文（i18n 只覆盖外壳字典）；
  `scaffold` 类外部 CLI 缺失时相关增强功能降级为不可用；真实模型输出存在波动，**不替代**确定性门禁

---

## 开源协议与第三方

本项目以 **MIT** 协议开源，全文见 [LICENSE](LICENSE)。

| 第三方内容 | 位置 | 许可 | 说明 |
|---|---|---|---|
| [oh-story-claudecode](https://github.com/zenstory-ai/oh-story-claudecode) | `lib/gates/vendor/`（7 个文件） | MIT | **字节级原样复制**，未修改；逐文件来源见 [NOTICE](lib/gates/vendor/NOTICE.md) |
| [story-skills](https://github.com/danjdewhurst/story-skills) | 不打包 | MIT | 本机安装后由其 CLI 提供 `init` 骨架增强；未安装即降级 |
| [screenwriting-skills](https://github.com/jtydhr88/screenwriting-skills) | 不打包 | MIT | 角色 prompt 仅按「skill 名 + 小节标题」引用结构方法论，不转录正文 |

许可全文与版权行已完整转录在 [LICENSES.md](LICENSES.md)，并随包分发以满足 MIT 的保留声明要求。
若你是上游作者且认为标注有误，欢迎指出，我们会立即修正。

---

## 致谢与方法论出处

本项目的判据实现为**原创工程结论**，下列著作只作为思想来源被引用，**未复制任何原文**：

- 罗伯特·麦基《故事》《对白》《人物》——场景、鸿沟、控制性理念、人物弧光
- 约瑟夫·坎贝尔《千面英雄》与克里斯托弗·沃格勒《作家之旅》——英雄之旅 12 阶段体系
- 悉德·菲尔德三幕范式、布莱克·斯奈德《救猫咪》节拍表、约翰·特鲁比《故事写作大师班》
  （经由 `sw-story-structure` 的方法论索引间接参考）

也感谢 DeepSeek Harness 提供的宿主能力，以及上述三个开源项目的作者把工具链公开出来。

<p align="center"><sub>墨井 · 弧光 —— 让每一章都经得起判定，再交给读者。</sub></p>
