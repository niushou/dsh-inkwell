# 兼容性报告（COMPAT）

> 调研与实施日期：**2026-12-29**（v5 复核更新：**2026-12-30**；**0.2.1 打磨修订：2027-01-01**）
> **0.2.1 修订说明（2027-01-01）**：本轮以本机 `app.asar` 解包出的 0.4.0-rc.2 源码为一手依据，逐条纠偏历史表述——① 删除对不存在目录 `host-e2e-fix/runs/*`、`host-e2e/*`、`ledger-fix/*` 的证据引用，改为 `本地验收记录 20261231/` 下真实存在的 m0–m3 报告，以及本轮 0.2.1 的 `本地验收记录 20270101/` 下 m4 报告；② 把历史 W7 隔离验收明确标注为**脚本化 mock LLM**（非真实模型，当轮无真实 API key），真实模型验收单列为 H-lane（需 `DEEPSEEK_API_KEY`）；③ 修正越界行号引用（`index.js`、`dispatcher.js` 行号漂移）为函数/导出名锚点；④ 补记 0.2.1 的宿主适配修复：对话页改用官方 `remote:session` 事件 RPC、`tools/post-execute` 改为 `(exec, result, next)` 并透传决策、租约绑定 `subagent/start|end`、Git 工作区技能根与宿主 `dsh-skill-filesystem` 对齐、委派触发记忆块与契约注入失败审计、受控章节编排工具 `inkwell_run_chapter` 与审校回执工具 `inkwell_review_submit`；⑤ **当前口径（0.2.1）**：模型工具 **13 个**、斜杠命令 **14 个**、Web 客户端注册槽位 **19 个**（其中 13 个 `tool.call.toolview` 工具卡片）；`docs/UI.md`、`docs/OPTIMIZATION-REPORT.md`、`docs/REVIEW-REPORT.md` 属于 0.2.0 及更早阶段的历史快照（其中的 11 工具 / 17 槽位 / 0.2.0 版本号与旧路径表述与当前实现冲突），**以本报告与 `docs/ARCHITECTURE.md` 为准**；`tools.skill` 会话内加载已由 2027-01-01 H-lane 真模型（`deepseek-official/deepseek-chat`）实跑验证，审校回执 `evidence` 必须为单个字符串的口径已写入回执契约尾注与 continuity/lint 提示词。
> 验收宿主：DeepSeek Harness Desktop 运行时 **0.4.0-rc.2**（宿主安装目录因人而异，本文统一写作 `<DSH 安装目录>`；桌面版自带 CLI 可执行文件，PATH 中通常没有全局 `dsh` 命令，需用绝对路径调用）。
> Node：系统 Node 与 DSH 自带 Node 并存；插件 `package.json` `engines.node` 为 `>=22`，`private: true`，零运行时 `dependencies`。
> **验收证据说明**：本文引用的 `m0–m4`、`h-lane`、`eval-*` 报告与截图保存在作者本地验收目录，**未随仓库分发**；可复现的确定性验证以 `test/` 内测试与 [CONTRIBUTING.md](../CONTRIBUTING.md)「构建与校验」为准。
> **证据分级纪律**：Context7 只作发现线索，不作最终裁决；版本相关 API 一律以固定 git tag 源码（`gh api repos/deepseek-ai/deepseek-harness/contents/...?ref=<tag>`）、本机 ASAR/分发文件只读核查或隔离临时 profile 实测为准。第一部分 A0 与第二部分 R1–R13 中引用 `master` 链接的早期 Context7 条目保留为历史调研记录，凡与**第六部分 / 第八部分固定 tag 核实结论**冲突者，以后者为准。

---

## 第一部分：开发前置文档查询记录（阶段 A0）

> 纪律：每个模块动手前**分别**用 Context7（官方文档）与 agent-reach（竞品与业界最佳实践）查一遍。
> 每条含「结论 + 证据链接 + 置信度 + 查询日期」。查不到写「未查到，置信度低」。

### A0.1 `lib/core/*`、`lib/story-cli/*`

| 工具 | 结论 | 证据 | 置信度 |
|---|---|---|---|
| Context7 | `defineTool({name, description, parameters, output:{schema,render}, execute})`；`parameters` 是**扁平表** `{name:{type,required?,description?}}`，不是 JSON Schema | https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/core/tools/README.md | 高 |
| Context7 | `ctx.tools.register` 注册即由 disposer 自动注销；参数在 execute 前自动校验 | https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/cookbook/adding-a-tool.md | 高 |
| agent-reach | 竞品「毛颖」用**零依赖 CLI 兜底**（init/stats/index/export/brief/check 六条命令）管理脚手架与静态体检 → 支持本方案「方案 C 逃生舱」的必要性 | https://github.com/lifangjin/dsh-maoying | 高 |

### A0.2 `lib/gates/chain.js`

| 工具 | 结论 | 证据 | 置信度 |
|---|---|---|---|
| Context7 | `tools/pre-execute` 返回 `PreToolDecision`：`{kind:'allow'}` / `{kind:'deny', reason, info?}` / `{kind:'cancel'}` / `{kind:'ask', reason?, displayReason?}` | https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/core/tools/src/contracts.ts | 高 |
| Context7 | `next()` 表示放行；`ctx.tools.guard()` 提供**单调拒绝**；`@deepseek-ai/dsh-scope` 提供 agent 级作用域过滤 | https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/tools.md | 高 |
| agent-reach | 竞品 Novel Forge 把门禁与审计放在**工具层与数据层**，零 token、规则可对着源码核；「同章改值=冲突拒绝；隐藏人物=正文出现其名即拦；旧版永不覆盖」 | https://github.com/huangziyuan-general/dsh-novel-forge | 高 |
| agent-reach | 竞品 Novel Studio 的审校要求「每条问题必须命中当前草稿**逐字摘录**，无依据幻觉自动过滤」 | https://github.com/yushui2022/dsh-novel | 高 |

### A0.3 `lib/ledger/*`

| 工具 | 结论 | 证据 | 置信度 |
|---|---|---|---|
| Context7 | story 项目是文档化的账本模型，`context` / `knowledge` / `continuity` / `clues` 各自有输出契约 | https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/subagent.md | 中 |
| agent-reach | 竞品 Novel Studio 用 SQLite schema 21 承载 canon；本方案坚持**文件真相源**，故不引入数据库 | https://github.com/yushui2022/dsh-novel | 高 |
| agent-reach | 竞品 Novel Studio 的「记忆未命中 / 冲突 / 预算省略」会显示在 ModelRun 记录里 → 支撑「省略必须可见」 | https://github.com/yushui2022/dsh-novel | 高 |

### A0.4 `lib/memory/*`

| 工具 | 结论 | 证据 | 置信度 |
|---|---|---|---|
| Context7 | 四层记忆与 scope 语义需区分「事实记忆」与「索引投影」，避免记忆层被当成真相源 | https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/persistence.md | 中 |
| agent-reach | `dsh-meow-memory`（**MITNC-1.0，只借鉴设计不复制代码**）：静态 section 恒定文本保 KV cache；首轮常驻块与每轮关键词命中块分离；按当前 project 锚定，未锚定只搜全局；中文关键词支持任一/全部/排除且**不需要分词或正则** | https://github.com/Phant0Meow/dsh-meow-memory | 高 |
| agent-reach | 公开的长上下文工程指南：上下文是**预算**不是容器；稳定前缀在前保缓存；每个来源单独预算；溢出时压缩或裁剪而不是挤掉别的来源 | https://designrounds.in/learn/context-engineering | 中高 |
| agent-reach | 公开的长篇 AI 写作工程实践：把「作者真相 / 视角知识 / 已存进度」拆成三份，从源头防止剧透 | https://zenstory.ai/research/long-novel-context-and-memory-engineering | 中高 |

### A0.5 `lib/context/*`

| 工具 | 结论 | 证据 | 置信度 |
|---|---|---|---|
| Context7 | 子代理应只拿到**范围明确**的上下文，不继承主编整个窗口；子代理可见性边界本身是上下文工程决策 | https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/subagent.md | 中高 |
| agent-reach | 长篇写作的 token 预算实践：**四档优先级**（关键 / 约束 / 相关 / 灵感）+ **CJK 感知**的 chars-per-token（通用英文 4 字符/token 会在中文上高估约一倍）+ 低于 500 字符的截断片段直接丢弃 | https://zenstory.ai/research/long-novel-context-and-memory-engineering | 中高 |
| agent-reach | 「细纲即数据结构」：把章、场景、冲突、铺垫建模成字段，程序才能校验；生成后做规则校验（死人复活 / 时间线倒流） | https://intl.cloud.baidu.com/en/article/13224598 | 中 |

### A0.6 `lib/orchestrator/*`

| 工具 | 结论 | 证据 | 置信度 |
|---|---|---|---|
| Context7 | `ctx.subagents.startActivation(spec)`：`provider` / `label` 必填；`name` 为 1–32 位小写字母数字连字符、首位字母、非 `lead`；`delivery: 'parent'\|'caller'`；返回 `{childId, name, messageId?, result, dispose}`；`result.stopReason === 'completed'` 且 `result.structured` 为结构化产出 | https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/subagent.md | 高 |
| Context7 | 官方示例：插件侧用 `startActivation({provider:'spawn', agentPreset:'cordis', cwd, delivery:'caller', outputSchema})` + `await activation.result` 校验 `result.structured` | https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/extensions/creation-recommendations/src/index.ts | 高 |
| Context7 | `ctx.subagents.capacityOf(caller)` 观测并发占用；`ctx.subagents.resolveMaxDepth(configured)` 解析深度策略 | https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/subagent/subagent/README.md | 高 |
| agent-reach | 竞品 Novel Forge 的九阶段看板 + 三道关卡全部本地确定性 → 支撑「零 token 机械判定」 | https://github.com/huangziyuan-general/dsh-novel-forge | 高 |
| agent-reach | 竞品「毛颖」：**主编 + 五帮手**，主编只做规划、衔接、验收、状态推进；上下文按需取（前章结尾约 1500 字 + 该章大纲 + 出场角色卡 + 活跃伏笔节选）；活跃伏笔超 15 条主动提醒 | https://github.com/lifangjin/dsh-maoying | 高 |

### A0.7 `index.js` + `cordis.patch.yml`

| 工具 | 结论 | 证据 | 置信度 |
|---|---|---|---|
| Context7 | bundle 契约：`package.json` 声明 `dsh.bundle.patch` 指向 patch 文件；patch 为 YAML 数组，用 `- insert:` 插入插件行，行内 `name` 写**包名**以便 Node 解析 | https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/develop/basic/publish.md | 高 |
| Context7 | agent preset 行：`config.id` 必填（小写字母数字连字符）、`config.plugins` 必填；可选 `name` / `description` / `order`；Loader 行 id 约定为 `preset-<id>`；**每条 preset 是独立的 Loader 行** | https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/preset/agent-preset/README.md | 高 |
| Context7 | `@deepseek-ai/dsh-tool-subagent`：`provider` 必填；`toolName` 每个实例必须唯一；`agentPreset` 与 `allowedAgentPresets` **仅 in-process spawn 支持**（fork 与外部后端拒绝）；`allowedAgentPresets` 必须包含 `agentPreset`；`maxDepth: 0` 禁止委派，缺省取宿主设置 `1` | https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/subagent/tool-subagent/README.md | 高 |
| Context7 | `ctx.systemPrompt.section({name, order, text, interpolate, replacement, retirement})` 返回 disposer；**必须显式 `interpolate: false`**；按 order 排序 | https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/cookbook/contributing-system-messages.md | 高 |
| Context7 | `ctx.commands.register({name, description, input?, handler, definitionId?, recordInput?})`；`name` 必须小写；handler 收 `{agent, rawInput}`，返回 `{kind:'success'\|'error', text?}`；**同名注册会抛错** | https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/interaction/commands/README.md | 高 |
| agent-reach | 竞品「毛颖」的做法：**工具面收窄**（主编只见角色委派 + 内部检索 + 协调；审校只读；考据只带联网 + 落笔记）；插件启动时把预设装进 `~/.dsh/.agent-presets/` 并写好声明行托管块 | https://github.com/lifangjin/dsh-maoying | 高 |
| agent-reach | 本机安装的 `@cocofhu/skillhub` 的 bundle patch 实际形态：`- insert: [- id: skillhub, name: '@cocofhu/skillhub']` —— 与官方文档一致 | 本机 `~/.dsh/profiles/desktop/node_modules/@cocofhu/skillhub/cordis.patch.yml` | 高 |
| agent-reach | `web` 平台（Exa 后端）**返回 RATE_LIMITED**；按纪律不换后端硬刷，改用宿主内置 `web_search` 补齐一次「context engineering / 长篇记忆架构」查询 | agent-reach 原文：*"Exa: You've hit Exa's free MCP rate limit"* | 高（失败本身已记录） |

### A0.8 `roles/` + `contracts/`

| 工具 | 结论 | 证据 | 置信度 |
|---|---|---|---|
| Context7 | 角色 preset 的 persona 用 `@deepseek-ai/dsh-persona` 的 `config.prefix`，渲染为 `deployment:persona-prefix` 段 | https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/preset/persona/README.md | 高 |
| agent-reach | 竞品 Novel Studio 的「作者始终可以直接修改正文 / 系统负责保存版本并恢复中断任务，不用一串强制校验替作者决定小说是否合格」 → 支撑 strict/lenient 双档 | https://github.com/yushui2022/dsh-novel | 高 |
| agent-reach | 竞品 Novel Forge「模型不会承认自己记混了，它只会继续往下写」→ 支撑「模型不能自批、发现即 findings」 | https://github.com/huangziyuan-general/dsh-novel-forge | 高 |

---

## 第二部分：R1–R13 结案

| # | 复核项 | 结论 | 证据 | 置信度 |
|---|---|---|---|---|
| **R1** | `ctx.systemPrompt.section` 签名 | **成立**。入参 `{name, order, text, interpolate, replacement, retirement}`；`text` 可为同步回调；返回 Cordis disposer；必须显式 `interpolate: false` | [contributing-system-messages.md](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/cookbook/contributing-system-messages.md) | 高 |
| **R2** | 本地 bundle 安装路径 | **成立**。`parseInstallSpec` 接受绝对路径或 `file:` / `link:` 前缀，从其自身 `package.json` 读取；CLI 通道 = `dsh plugin --profile <name> add <package-or-dir-or-tarball>`（桌面版自带 `<DSH 安装目录>/`，须先 `dsh plugin --help` 核对子命令），GUI 兜底 = Plugins 面板装本地目录 | [install-spec.ts](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/boot/plugin-manager/src/install-spec.ts)、`<DSH 安装目录>/` | 高（CLI 隔离实测见第八部分 W7 回填） |
| **R3** | agent preset 声明格式 | **成立**。`config` 字段：`id`（必填）、`plugins`（必填）、`name`、`description`、`order`；persona 用 `@deepseek-ai/dsh-persona` 的 `config.prefix`；每条 preset 是**独立的 Loader 行**，无原地编辑机制 | [agent-preset README](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/preset/agent-preset/README.md) | 高 |
| **R4** | subagent `agentOptions`（model / reasoningEffort） | **成立**。支持 provider / model / adapter-owned `reasoningEffort` / 正数 `maxTokens`；`modelSelection: true` 才向模型暴露路由字段；**需 provider 支持**（spawn-in-process 支持） | [tool-subagent README](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/subagent/tool-subagent/README.md) | 中高 |
| **R5** | `agentPreset` 于 spawn 可用 | **成立**。`agentPreset` 同时存在于工具 config 与 `startActivation` spec；**只有 in-process spawn 支持**，fork 与外部后端直接拒绝；省略则继承父组合 | [subagent README](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/subagent/subagent/README.md) | 高 |
| **R6** | `maxDepth` 与并发容量 | **成立**。`maxDepth` = 绝对委派深度上限（`0` 禁止委派；缺省取宿主设置 `1`）；`ctx.subagents.resolveMaxDepth(configured)` 解析深度策略；`ctx.subagents.capacityOf(caller)` 观测并发占用 | [subagent.md](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/subagent.md) | 高 |
| **R7** | 工具白名单 + 写目录限制 | **成立（白名单是 `dsh-tool-registry-native.allow`，不是 `plugins` 列表）**。preset 的 `plugins` 只做增量挂载，不会移除宿主全局工具；墨井每个角色 preset 末尾挂 `@deepseek-ai/dsh-tool-registry-native`（`id: role-tool-registry`），`config.allow = allowedToolNamesForRole(role)`，真实模型声明与调用、子代理都受该集合裁剪。**目录级写限制未找到一等 API** → 改由插件的 `tools/pre-execute` 钩子**按路径强制** | [agent-preset-registry README](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/preset/agent-preset-registry/README.md)、[tool-fs README](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/fs/tool-fs/README.md)、墨井 `docs/ARCHITECTURE.md` 5.3；隔离真宿主（0.4.0-rc.2，脚本化 mock LLM）实测见 `本地验收记录 20261231/m0-e2e-report.json`、`m1-skills-e2e-report.json`、`m2-e2e-report.json`、`m3-e2e-report.json` | 白名单 高 / 目录限制 中（改用钩子强制） |
| **R8** | 技能发现根 / 工具包真名 | **成立**。发现根按 rank：`<projectRoot>/.dsh/skills`(100) → `<projectRoot>/.agents/skills`(200) → `Config.customSkillDirs`(300) → `$DSH_HOME/skills`(400) → `$DSH_AGENTS_HOME/skills`(500) → bundled(600)。`resolveAgentsHome()` ⇒ `~/.agents/skills` 命中 rank 500。工具包真名：`@deepseek-ai/dsh-tool-fs`、`@deepseek-ai/dsh-tool-fs-search`、`@deepseek-ai/dsh-tool-subagent`、`@deepseek-ai/dsh-tool-skill`、`@deepseek-ai/dsh-persona`、`@deepseek-ai/dsh-agent-preset`、`@deepseek-ai/dsh-skill-filesystem`、`@deepseek-ai/dsh-tool-todo` | [skill-filesystem/src/index.ts](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/skill/skill-filesystem/src/index.ts)、[home-paths README](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/util/home-paths/README.md) | 高 |
| **R9** | `@deepseek-ai/dsh-experimental-claude-code-mods` | **包存在，但为 alpha**。可「guard tool calls / rewrite prompts / add commands and tools」，但需 `dsh-working-directory` + `dsh-agent`，且官方明确「未服务的 event 在加载时上报」。**本方案不依赖它**——门禁链自实现 | [claude-code-mods README](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/experimental/claude-code-mods/README.md) | 存在 高 / 可复用低 |
| **R10** | `ctx.sidebarRightTabs.register` | **成立**（M3 预留）。`register({id, kind, patterns, canOpen, title})` 返回 disposer；必须包在 `ctx.effect` 里；同 id 重复注册抛错 | [sidebar-right.md](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/sidebar-right.md) | 高 |
| **R11** | `ctx.sessionPersistence` + `agents.resume` | **成立**。`ctx.sessionPersistence` 为追加式持久化（事件从 seq 0 连续、从不改写）；`ctx.agents.resume({resumeSessionId})` 重新打开会话并保留其记录的模型选择 | [persistence.md](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/persistence.md) | 高 |
| **R12** | `tools/pre-execute` / `tools/post-execute` | **成立**。`ctx.on('tools/pre-execute', async (exec, next) => PreToolDecision)`；`ctx.tools.guard()` 提供**单调拒绝**；`tools/execute` 可包一层做 deadline / retry / metrics；作用域过滤由 `@deepseek-ai/dsh-scope` 提供 | [tools.md](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/tools.md)、[adding-a-tool.md](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/cookbook/adding-a-tool.md) | 高 |
| **R13** | Node 版本口径 | **成立**。系统 node 26.12.1 与 DSH 自带 24.22.3 并存，story CLI 要求 Node 18+ → 两者皆可。插件内调用 story CLI **用绝对路径 + 明确解释器**（优先 `process.execPath`） | 本机实测 + `runtime.json` | 高 |

---

## 第三部分：实施期实测修正（**这些覆盖了方案里的猜测**）

> 以下每条都在本机 rc.4 上**实测**过，不是文档推断。

### C1. story CLI 的调用形态（实测，方案 §7.4 原写法有误）

| 命令 | 正确调用 | 实测依据 |
|---|---|---|
| `prose` | `story prose -`（**从 stdin 读一段文本**），**不能**同时给 `--path` | 同时给会报 `Conflicting project paths`；给文件路径会报 `is a file; pass the folder that contains it` |
| `voices` | `story voices - --path <项目根>`（需要项目上下文） | 只给 `-` 会以 cwd 当项目，报 `is not a story project` |
| 其余 | `--path <项目根>` | `--help` 明示「Project root for every command except init, import, and lsp」 |
| `init` | `story init <书名> --dir <目录> --force` | 目标目录已存在时必须加 `--force` |

### C2. story CLI 的 `--json` 输出契约（实测）

```json
{ "apiVersion": "story/v2", "command": "<命令>", "ok": true,
  "data": { /* 各命令不同 */ }, "diagnostics": [ /* findings 在这里 */ ], "writes": [] }
```

- **findings 在 `diagnostics`**，不在 `data` 里：`{severity:'error'|'warning', file, chapter, message, code, check}`。
- `data` 各命令形态不同：`continuity` → `{errors, warnings, coverage}`；
  `prose` → `{chapters:[{analysis:{filterWords,adverbs,...}}], phrases, similarNames}`；
  `voices` → `{profiles, unattributed}`；`names` → `{names:[{name,status,clashes,lookalikes}]}`；
  `clues` → `{rows, totals}`；`mentions` → `{mode:'audit', names, chapters, matches}`。
- → `lib/gates/chain.js` 里的 `fromDiagnostics` / `fromProse` / `fromVoices` / `fromNames` / `fromClues`
  就是按这五种形态分别写的映射器。

### C3. story 项目的实际结构（实测）

```
story.md  chapters/  characters/  continuity/{state.md,clues/,promises/,questions/}
glossary/ plot/{timeline.md,arcs/}  scenes/  style-sheet.md  worldbuilding/
```

- 章节文件命名 **`chapter-NN.md`（两位补零）**，不是 `chapter-NNN.md`。方案 §7.6 的 `findChapterFile` 已按两位优先修正。
- 章节 frontmatter 键：`title / number / pov / locations / characters / mentions / arcs-advanced / status / mode / date / time / word-count`。
- 角色状态枚举：**`alive / deceased / unknown / missing / cut`**（`--status deceased` 记录死亡）。

### C4. 连续性检查的严重度需要墨井升级（实测 + 设计决策）

`story continuity` 把「已故角色重新出现在 cast」报成 **warning**（`code: deceased-in-cast`）。
story CLI 只陈述事实、不替作者定级；但墨井的「一票否决」清单要求死人复活必须阻断。
→ `lib/gates/chain.js` 引入 `BLOCKING_CONTINUITY_PATTERNS`：
`deceased-in-cast`、`revive`、`planted-after`、`reveal-before`、`numbering-gap` → **升级为 blocking**。

### C5. oh 脚本副本：全部字节一致，且是 7 个文件不是 4 个（实测）

- `check-ai-patterns.js` / `check-degeneration.js` / `check-outline-contract.js` 在
  `story-long-write` / `story-deslop` / `story-review` / `story-short-write` / `story-import`
  五个 skill 目录下的副本 **SHA-256 完全相同**（`A2CD049F…` / `E917B3E4…` / `C6622620…`），
  无版本差异需要记录。
- `check-ai-patterns.js` 额外 `require` 三个兄弟文件：`style-whitelist.js`、
  `ai-patterns-long.js`、`ai-patterns-short.js`；
  `check-outline-contract.js` 额外 `require` **`wordcount_core.js`**（方案 §4 M-e 漏列）。
  → 实际需要复制 **7 个文件**。

### C6. oh 脚本的 CLI 形态与豁免机制（实测）

```
check-degeneration.js   [--check] [--json] [--fail-on=blocking|review_required|all] <file...>
check-ai-patterns.js   [--check] [--json|--summary] [--mode=auto|long|short]
                        [--fail-on=...] [--respect-skip] <file...>
check-outline-contract.js --json [--strict] <细纲路径...> | --json [--strict] --project <书目录> --chapter N
```

- 退化脚本的 finding `type` 取值实测到 `verbatim-repeat`（复读，blocking）、
  `meta-leak`（工程词泄漏，blocking）等；`near-repeat` 为 advisory。
- **豁免标记**：`<!-- 去味:跳过 -->` 必须落在**文件前 6 行**，且**必须传 `--respect-skip`**，
  此时 blocking / review_required 降为 advisory。正则：
  `/<!--[ \t]*去味[ \t]*(：|:)[ \t]*跳过[ \t]*-->/`。
  墨井的 `hasSkipMarker()` 与该正则**逐字一致**。
- 项目内 `.deslop-whitelist` 的字面片段由脚本自身排除，**墨井不改脚本**。

### C7. `defineTool` 的 `parameters` 是扁平表（实测文档确认）

方案 §7.3 只写「参数用 defineTool 的 parameters / output / execute 三段式」，
实施时确认 `parameters` 的形状是 `{name: {type, required?, description?}}`，
由 `defineTool` 内部转成 JSON Schema 并做参数校验。
本插件另带一份**降级实现** `lib/core/define-tool.js`（宿主的 `@deepseek-ai/dsh-tools`
不可解析时启用），保证插件仍能加载。

### C8. 对方案目录树的修正（两处自相矛盾）

| 方案原文 | 实际做法 | 原因 |
|---|---|---|
| §5.1 把 `chain.js` / `inkwell-rules.js` 与 4 个 oh 脚本同放 `lib/gates/`，同时 §4 M-e 要求 `lib/gates/package.json` 为 `{"type":"commonjs"}` | oh 脚本移入 **`lib/gates/vendor/`**（自带 `{"type":"commonjs"}`），`lib/gates/*.js` 保持 ESM | 同一个目录下无法同时是 CJS 与 ESM。原样拷贝字节级不变这一要求**已满足** |
| 真相源目录含 `正文/`，正文落盘写 `正文/chapter-NNN.md` | 正文目录默认 **`chapters/`**（story CLI 的约定），`正文/` 仍在受保护目录列表内；落盘文件名 `chapter-NN.md` | story CLI 只认 `chapters/`；把墨井的正文字目录指向别处会导致 CLI 看不到章节。`正文/` 保留在守卫列表，是为了兼容作者自己用中文目录布局的作品 |

### C9. 「旧版永不覆盖」的具体落法

- 目标文件不存在 → 直接原子 `rename` 落盘。
- 目标文件存在且内容**完全相同** → 判为**真重复**（`INK-DUP-001`）→ 阻断，除非显式放行。
- 目标文件存在且内容**不同** → 必须 `mode=revision`；写入 `chapter-NN.r2.md` / `r3.md` …，**原文件保留**。

### C10. `tools/pre-execute` 的 agent 身份与角色守卫（v5 复核更新）

**结论**：`ToolExecution` 本身**没有** `agentPreset` 字段，但它携带 `name / arguments / agent / callId`（`agent.session` 为会话句柄）。
因此角色解析**绝不信任 `exec.agentPreset` / `exec.preset` 自报字段**（`lib/core/project-context.js` `resolveRoleIdCore`）：
当 `exec.agent` 存在时，只通过宿主 preset 服务解析当前会话的真实 preset——依次尝试
`ctx.agentPresets.presetForSession(agent.session)` 与 `service.remoteComposedPreset(agent)`；
拿不到会话身份且 `exec.agent` 存在时，`guardRoleScope` 按**最小权限 fail-closed 拒绝写入项目路径**（`index.js` L238–241）。
仅当 `exec.agent` 不存在（纯库级/非会话调用）时才允许回退读取显式传入的角色标识。

守卫入口 `runGuardChecks`（`index.js` L262–271）按固定顺序执行三层判定：
1. 配置损坏 fail-closed：`墨井/config.json` 解析失败时，非只读工具一律拒绝（L263–265）；
2. `guardWriteIntent`（L182–220）：拦截 raw fs `write/edit` 与已知 shell 工具名对真相源目录、`acks.json` 等控制文件、越界真实路径的写入；
3. `guardRoleScope`（L223–259）：拦截角色 raw fs 写集越界（按 `role-policy` 的 `ROLE_FS_WRITE_SCOPE` 与受控写集分离原则）。

注册方式（`index.js#apply`）：同时注册 `ctx.on('tools/pre-execute', ...)`（返回 `{kind:'deny', reason}`，内部异常也 fail-closed 返回 deny）与 `ctx.tools.guard(fn)`（单调终局拒绝，返回 reason 即 deny、返回 `undefined` 放行，后注册 guard 无法翻案）。

---

## 第四部分：明确「未验证」清单

> 纪律：任何未在真实宿主或真实模型上跑过的项一律标 `UNVERIFIED` / `BLOCKED`，绝不计入 PASS 分母。
> W7 真宿主隔离冒烟已于 2026-12-30 修复后在 rc1/rc2 隔离环境执行，本表与第八部分 8 项矩阵已按实际覆盖范围回填（未在本轮宿主验收重跑的项目明确标为“部分/未重测”，不计入 PASS）；证据文件见 `本地验收记录 20261231/` 下的 m0–m3 报告（脚本化 mock LLM，非真实模型；真实模型 H-lane 见本轮 0.2.1 验收记录）。

| 项 | 状态 | 解除条件 |
|---|---|---|
| 插件能否在本机 `0.4.0-rc.1/rc.2` 隔离 profile 加载并叠加 bundle patch | **已验证（2026-12-30 修复后复测；2027-01-01 0.2.1 复测）**：隔离 HOME/DSH_HOME 下官方 CLI `plugin add` 安装 tgz exit 0，真实 Loader 根 Fiber state=2、**13 个模型工具**注册、8 个 preset 无 broken；严禁触碰真实 `~/.dsh` | `本地验收记录 20261231/m0-e2e-report.json`、`m2-e2e-report.json`；0.2.1 `本地验收记录 20270101/m4-fixes-e2e-report.json`（隔离 profile 安装与加载实测） |
| 根 `ctx` 注册的工具 / `systemPrompt.section` / `guard` 对 preset agent 是否可见 | **已验证（rc1/rc2）**：8 个角色 `tools.getAll(agent)` 与 `allowedToolNamesForRole` 逐项一致；脚本化 mock LLM 请求的 `messages` system 段含 `【墨井 · 铁律】` 与墨井状态指针；writer 的读/写守卫在真实工具管线上生效 | `本地验收记录 20261231/m2-e2e-report.json` 与 `m1-skills-e2e-report.json`：`facts.visibility`、`facts.adapterLog`、`facts.pipelineCalls`、`facts.modelWrite` |
| 子代理内部工具执行触发的 `tools/pre-execute` / `guard` 是否冒泡到根 `ctx` 监听 | **部分已证（0.4.0-rc.2 隔离真宿主 + 脚本化 mock LLM）**：chief 委派创建的 writer 子代理 `composedPreset=inkwell-writer`，子代理 `tools.getAll` 16 项=writer allowlist、无 `pwsh`/`subagent`，返回固定文本；子代理内部另发写工具调用的守卫冒泡未单独触发（同一根 listener，单测覆盖）；0.2.1 新增 `subagent/start|end` 监听以把租约绑定到真实子代理 runId | `本地验收记录 20261231/subagent-e2e-report.json`；单测 `test/cases/host-contract-fixes.spec.mjs` |
| PTC（Programmatic Tool Calling）嵌套 `exec.parent` 内部工具调用的守卫冒泡与角色解析 | **UNVERIFIED (PTC nested exec)** | 需要支持 PTC 的宿主会话专项打点；当前代码不对 `exec.parent` 做未核实假设 |
| `@deepseek-ai/dsh-tool-fs` / `-fs-search` / `-subagent` / `-skill` / `dsh-persona` / `dsh-agent-preset` / `dsh-skill-filesystem` / `dsh-tool-todo` / `dsh-tool-registry-native` 在目标宿主运行时的可解析性 | **已证（rc1/rc2）**：8 个预设全部激活、无 broken；真实委派成功；无 `Cannot find package` | 同左两个最终 run 的 `facts.presets`、`facts.agents`、`facts.delegation` 与 `stderr.log` |
| `tools.skill` 在会话内实际加载写作 skill | **已验证（2027-01-01 H-lane 真模型）**：隔离 Electron + `deepseek-official/deepseek-chat`，writer 子代理真实调用 `skill` 读取 `story-setup/.../genre-styles/刑侦探案悬疑.md`；会话落盘含契约块、触发记忆块、题材引用；continuity 审校与 writer 回执均 `receiptValid:true`，gate 输出可读（`判定：block` 正确阻断未放行草稿），未写生效稿 | `本地验收记录 20270101/h-lane-report.json`（脱敏）、`h-lane-out/electron.log` |
| `ctx.agents.resume` 的跨会话恢复效果 | **UNVERIFIED**（M3 范围，不在本轮扩实现） | M3 立项后在隔离 profile 验证 |
| `ctx.subagents.startActivation` 在本机的 `outputSchema` 能力 | **部分已证**：`0.4.0-rc.1` 源码类型已移除 `outputSchema`（第八部分），运行时 `supportsOutputSchema` 探测兜底；rc1/rc2 真实委派已返回子代理回执（`CHILD_FIXED_REPLY`），未做结构化 `outputSchema` 专项 | 同左两个最终 run 的 `facts.delegation` |

## 第五部分：能力探测与降级矩阵

| 缺失/变化的依赖 | 降级或兜底行为 | 代码位置 |
|---|---|---|
| 宿主 `outputSchema` 能力为 `false`（如 `0.4.0-rc.1`/`0.4.0-rc.2` 或 provider 未声明） | **不向 `startActivation` 传原生 `outputSchema`**（仅当 `supportsOutputSchema(ctxOrSubagents, provider) === true` 才传）；改在任务包尾部追加 `buildReturnFormatNote(schema)` 格式说明；`parseSubagentResult` 优先读旧宿主 `result.structured`（若存在），否则从 `result.output` 文本块中用 `extractJsonObject` 提取 JSON 并校验；非 JSON / `stopReason !== 'completed'` 判失败（审校环节升级 `INK-REVIEW-FAILED` blocking） | `lib/subagent/capabilities.js`、`lib/orchestrator/dispatcher.js#dispatchOne`、`#parseSubagentResult` |
| story CLI 整体不可用 | 判定链仍跑本地确定性步骤（outline/structure/vendor 脚本/依赖闭合等），缺失的 story 步骤标 `unavailable`，并生成 **`INK-GATE-COVERAGE`（`review_required`，非 advisory）**：`coverageComplete=false` 时 `canPromote=false`、`canCommit=false`，在 `strict: true` 与 `strict: false` 下**都必须由作者本人 `inkwell ack --rule INK-GATE-COVERAGE --scope chapter` 放行**后才能晋升 | `lib/story-cli/locate.js`、`lib/gates/chain.js` L762–787 |
| story CLI 缺某个命令 | 该步骤标 `unavailable`，其余步骤照跑；同样触发上述 `INK-GATE-COVERAGE` `review_required`（不静默放行） | `lib/story-cli/api.js`、`lib/gates/chain.js` |
| 宿主的 `@deepseek-ai/dsh-tools` 不可解析 | 用本地 `lib/core/define-tool.js` 等价实现（扁平 `parameters` 表 → JSON Schema 校验 + `output.schema`/`render`） | `lib/core/define-tool.js`、`index.js` 顶部 |
| `ctx.subagents` 不可用 | 自由委派继续走宿主原生 `dsh-tool-subagent`（`cordis.patch.yml` 7 个角色工具），由 `lib/orchestrator/delegate.js` 在 `tools/pre-execute` 注入契约块与触发记忆并施加 `maxParallel` / 按章单飞 / 次数与提示词预算 / 租约；受控编排 `inkwell_run_chapter` 经 `Dispatcher` 调用 `ctx.subagents`，不可用时返回 `{ok:false, code:'SUBAGENT_UNAVAILABLE'}` 并给出降级指引 | `lib/orchestrator/delegate.js`、`lib/orchestrator/chapter-loop.js`、`index.js`、`cordis.patch.yml` |
| `ctx.systemPrompt` / `ctx.commands` / `ctx.tools.guard` 缺失 | 可选链调用不抛错；工具通过 `ctx.tools.register` 注册；guard 与 `tools/pre-execute` 双通道尽力注册 | `index.js#apply` |
| story-skills 外部家族 skill 未安装 | `inkwell_doctor` 报告缺口与 `installed:false`，**不自动安装、不编造 skill 字段**；派单块如实标未安装 | `lib/core/role-policy.js`、`lib/core/doctor.js`、`lib/orchestrator/delegate.js` |

## 第六部分：跨版本破坏性变更复核（v5 固定 tag 源码重核，覆盖旧版 rc.4 误判）

> **纠错声明（重要）**：本节旧版曾把「`outputSchema` 已移除」笼统归到 `0.3.0-rc.4` 名下，并写死「`startActivation` 不再传 `outputSchema`」。经 `gh api` 对四个固定 tag 的 `packages/subagent/subagent/src/types.ts` 逐行核实，**该说法在 `0.3.0-rc.4` / `0.3.0-rc.5` 上不成立**：`0.3.0-rc.4` 与 `0.3.0-rc.5` 仍完整保留 `SubagentStartRequest.outputSchema`、`SubagentResult.structured` 与 `SubagentCapabilities.outputSchema`；**移除发生在 `0.4.0-rc.1`，并延续到 `0.4.0-rc.2`**。
> 因此插件代码已改为**运行时能力探测**而非按版本号一刀切（见第五部分首行与第八部分 8.2）。

| # | 变更 | 精确版本区间与证据 | 墨井的适配（已落地） |
|---|---|---|---|
| V1 | `SubagentStartRequest.outputSchema` / `SubagentResult.structured` / `SubagentCapabilities.outputSchema` 移除 | `0.3.0-rc.4`（L144、L191、L248）与 `0.3.0-rc.5`（L144、L191、L248）**仍存在**；`0.4.0-rc.1` 与 `0.4.0-rc.2`（`SubagentCapabilities` L139–144、`SubagentStartRequest` L150 起、`SubagentResult` L228–245）**已移除**，回执统一为 `output`（`ContentBlock[]`，0.4.x L235）+ 可选 `diagnostic`（L243）+ `stopReason`（L245）。固定 tag 链接见第八部分 8.1 | `dispatcher.js#dispatchOne` 用 `supportsOutputSchema(this.subagents, provider)` 动态判定：`useNativeSchema` 为真才传 `outputSchema`；为假时生成 `buildReturnFormatNote(schema)` 附在 prompt 尾部，`parseSubagentResult` 兼容旧 `structured` 与从 `output` 提取 JSON；返回携带 `diagnostic` 与 `stopReason` |
| V2 | `ToolExecution` 无 `agentPreset` 字段 | `exec.agent.session` + `agentPresets` 服务解析 | `project-context.js#resolveRoleIdCore` 在 `exec.agent` 存在时只走会话 preset 服务（`presetForSession` / `remoteComposedPreset`），拒绝自报 `exec.agentPreset` 伪造身份（见 C10） |
| V3 | `ctx.tools.guard(guard)` 为单调终局拒绝 | 返回 reason 即 deny，后注册不能翻案 | `index.js#apply` 注册 `ctx.tools.guard` 终局护栏，与 `tools/pre-execute` 双通道并存；两者共用 `runGuardChecks` 且异常均 fail-closed |
| V4 | `ctx.systemPrompt.section` 支持 `interpolate / replacement / retirement`；`allowedAgentPresets` 属于 `tool-subagent` Config | tag 源码与官方 README 核实（见第八部分 8.7 证伪清单） | `index.js#apply` 显式传 `interpolate:false, replacement, retirement`；`cordis.patch.yml` 仅在 chief 的 7 个 `@deepseek-ai/dsh-tool-subagent` 实例配置 `agentPreset` + `allowedAgentPresets:[<自身>]` + `maxDepth:1` |

`agent-reach github search` 复核（历史记录）：上游 `deepseek-ai/deepseek-harness` 仓库存在（MIT，TypeScript，Cordis）。

---

## 第七部分：结构层与命名口径（2026-12-29 重审落地）

| 项 | 口径 | 落点 |
|---|---|---|
| 英雄之旅阶段表 | 12 阶段（Vogler 运行期主表 id + 中文名 + 别名 + 1–12 数字归一；Campbell 17 阶段 5-6-6 仅作源流对照，编号不混用） | `lib/story/hero-journey.js`（单一事实源） |
| 细纲阶段卡 | front matter `hero_journey: {stage, function, turn, arc, end_state, track, regression, order}`；兼容平铺 `hero_stage` 等；`track` 区分视角/支线轨道，`regression` 仅用于同轨刻意回退/插叙声明 | 同上；模板见 `references/hero-journey.md` |
| 阶段校验规则 | `INK-HERO-001`(未声明，仅 `heroJourneyRequired:true` 时 blocking，否则不报) / `002`(非法阶段名, blocking) / `003`(阶段卡空壳, advisory) / `004`(同轨回退未声明 `regression:true`, review_required) / `005`(同轨相邻声明章跨度 > `heroMaxStageJump` 默认 4, advisory) / `006`(显式 `order` 与阶段标准序号不符, review_required) | `lib/story/hero-journey.js`（`validateHeroJourney` L218–292）、`lib/gates/structure-gate.js`（`chain.js` L536 将 `ctx.maxStageJump ?? cfg.heroMaxStageJump` 传入） |
| 细纲契约 | `outline-contract.js` 调 vendor `check-outline-contract.js`，映射 `INK-OUTLINE-001..009`；vendor blocking 在 `outlineContractStrict=false`（默认）降为 review_required，`true` 时保持 blocking | `lib/gates/outline-contract.js`、`lib/gates/chain.js` |
| 细纲解析顺序 | 显式 `outlinePath` → `大纲/细纲_第0*N章*.md`（vendor 口径）→ `findOutline`（含 `细纲_第N章` 与模糊前缀） | `lib/gates/outline-contract.js#resolveOutlineFile` |
| 依赖闭合 DSL | `码头` / `1|码头告别` / `?老屋` / `!禁写` / `任一：A|B` / `/regex/`；对象 `{text, order, soft, forbid, any, regex}` | `lib/gates/inkwell-rules.js#parseSceneRequirement` |
| 依赖闭合规则 | `INK-DEP-001` 缺失 blocking；`002` 顺序倒置 blocking；`003` 禁写出现 blocking；`004` 软要求缺失 advisory | 同上 `checkDependencyClosure` |
| 判定链步骤数 | **12 段**（最前插入 `outline` 细纲契约、`structure` 结构层） | `lib/gates/chain.js#GATE_STEPS` |
| 任务包结构块 | 紧跟细纲块（priority 0，不可裁剪）：`【本章结构任务｜英雄之旅 第N/12阶段】` 阶段/功能/转折/弧光/终点/regression 说明/写作要求；必写场景按 DSL 渲染语义标签 | `lib/context/packer.js#renderStructureBlock / renderSceneRequirement` |
| 记忆可见性 | 新增 `story_design` 类（架构/人物/审校/账本可见；写手/scout 不可见） | `lib/memory/views.js#DESIGN_KIND_AUDIENCE` |
| 配置项 | `outlineContractStrict:false`、`heroJourneyRequired:false`、`heroMaxStageJump:4` | `lib/core/config.js#DEFAULT_CONFIG` |
| 配置归一化 | 装载时夹紧数值（`heroMaxStageJump` 1–12、`maxParallel` 1–8、`taskPackBudgetTokens` 500–200000…）、枚举落白名单、`null` 视为未写。**笔误不得静默关掉检查** | `lib/core/config.js#normalizeConfig` |
| 结构档 | `loose`（既有书稿）/ `standard`（新书默认，`inkwell init` 写入）/ `enforced`（改稿期）；只改两个结构开关，保留作者其它键，配置损坏时拒绝覆盖 | `lib/core/config.js#PROFILES / saveProfile`；`cli/inkwell.mjs config` |
| 大纲文件识别 | 只认 `细纲`/`第N章`/`chapter`/`outline` 命名的 `.md`，递归覆盖分卷子目录（深度 ≤3）；`卷纲2.md` 这类带数字的笔记不再被误读成「第 2 章」 | `lib/story/hero-journey.js#OUTLINE_NAME_RE / listOutlineFiles` |
| 全书结构体检 | `inspectStructure()` → 覆盖度 / 缺哪些阶段 / 倒序 / 逐章问题 / 未声明章节；**只读，不放行门禁** | `lib/gates/structure-gate.js#inspectStructure`；`inkwell structure`、`inkwell_structure_report` |
| YAML 方言 | 支持嵌套块、`- 值` 列表、流式 `[{k: v}, ...]` 与块式 `- key: v` 续行对象列表；键名冒号须后跟空格/行尾（`http://` 不误判）；emit 用流式单行，往返一致 | `lib/core/yaml-lite.js` |

---

## 第八部分：固定 tag 源码核实、运行时契约与已证伪清单（v5 权威章节）

### 8.1 四个宿主 tag 的 `types.ts` 精确证据矩阵（`gh api` raw 原文核验）

核实命令（对每个 `<tag>` 执行，2026-12-30 实跑成功；原文与行号清单留档于 harness `evidence/types-<tag>.ts` 与 `evidence/types-tags-line-evidence.json`）：

```bash
gh api "repos/deepseek-ai/deepseek-harness/contents/packages/subagent/subagent/src/types.ts?ref=<tag>" \
  -H "Accept: application/vnd.github.raw+json"
```

| 固定 tag | `SubagentCapabilities.outputSchema` | `SubagentStartRequest.outputSchema` | `SubagentResult.structured` | `SubagentResult.output` / `stopReason` | 可复核 URL（精确到行） |
|---|---|---|---|---|---|
| `dsh-v0.3.0-rc.4` | **存在**：L144 `readonly outputSchema: boolean`（接口 L140 起） | **存在**：L191 `readonly outputSchema?: ObjectJsonSchema`（接口 L152 起） | **存在**：L248 `readonly structured?: unknown`（接口 L232 起） | L239 / L258（`diagnostic` L256） | https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/packages/subagent/subagent/src/types.ts#L191 （`structured` 见同文件 [#L248](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/packages/subagent/subagent/src/types.ts#L248)，capabilities 见 [#L144](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/packages/subagent/subagent/src/types.ts#L144)） |
| `dsh-v0.3.0-rc.5` | **存在**：L144 `readonly outputSchema: boolean`（接口 L140 起） | **存在**：L191 `readonly outputSchema?: ObjectJsonSchema`（接口 L152 起） | **存在**：L248 `readonly structured?: unknown`（接口 L232 起） | L239 / L258（`diagnostic` L256） | https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.5/packages/subagent/subagent/src/types.ts#L191 （`structured` 见同文件 [#L248](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.5/packages/subagent/subagent/src/types.ts#L248)，capabilities 见 [#L144](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.5/packages/subagent/subagent/src/types.ts#L144)） |
| `dsh-v0.4.0-rc.1` | **已移除**（`SubagentCapabilities` 全接口 L139–144 仅含 `agentOptions`/`agentPreset`/`depthLimit`） | **已移除**（接口 L150 起，全文件无 `outputSchema`） | **已移除**（接口 L228 起，全文件无 `structured`） | L235 `readonly output: readonly ContentBlock[]` / L245（`diagnostic` L243） | https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.1/packages/subagent/subagent/src/types.ts#L139 （`SubagentStartRequest` 见 [#L150](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.1/packages/subagent/subagent/src/types.ts#L150)，`output`/`stopReason` 见 [#L228](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.1/packages/subagent/subagent/src/types.ts#L228)） |
| `dsh-v0.4.0-rc.2` | **已移除**（`SubagentCapabilities` 全接口 L139–144 仅含 `agentOptions`/`agentPreset`/`depthLimit`） | **已移除**（接口 L150 起，全文件无 `outputSchema`） | **已移除**（接口 L228 起，全文件无 `structured`） | L235 `readonly output: readonly ContentBlock[]` / L245（`diagnostic` L243） | https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.2/packages/subagent/subagent/src/types.ts#L139 （`SubagentStartRequest` 见 [#L150](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.2/packages/subagent/subagent/src/types.ts#L150)，`output`/`stopReason` 见 [#L228](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.2/packages/subagent/subagent/src/types.ts#L228)） |

### 8.2 `outputSchema` 运行时能力探测规则（不按版本号硬编码）

- 实现：`lib/subagent/capabilities.js` 导出 `resolveSubagentCapabilities(ctxOrSubagents, providerName = 'spawn')` 与 `supportsOutputSchema(ctxOrSubagents, providerName = 'spawn')`。
- 探测源优先级合并（多源防御式读取，任何 getter 抛错都被 `safeGet` 吞掉不致命）：`getCapabilities(providerName)` → `capabilitiesOf(providerName)` → `getProvider(providerName).capabilities` → `providers`（Map / Array / 普通对象）→ `subagents.capabilities` → 实例自身字段。**只有明确出现 `outputSchema === true`（布尔真）才判支持**，字符串 `'true'`、缺字段、`undefined` 一律判不支持（`merged.outputSchema = merged.outputSchema === true`）。
- 调用点：`lib/orchestrator/dispatcher.js#dispatchOne` 先算 `const useNativeSchema = Boolean(schema) && supportsOutputSchema(this.subagents, provider);`，仅当为真才设置原生 `outputSchema`。因此同一套代码在 `0.3.0-rc.4`/`rc.5` 且 provider 声明支持时走原生 schema，在 `0.4.0-rc.1`/`rc.2` 或未声明 provider 上自动改走「格式说明 + 文本 JSON 提取 + schema 校验」，不依赖宿主版本字符串猜测。
- 超时清理：`dispatcher.js#dispatchOne` 用 `Promise.race([activation.result, timeoutPromise])` 实现超时；命中 `SUBAGENT_TIMEOUT` 时在 `catch` 中尽力 `await activation.dispose()`，`finally` 清 timer 并释放调度器并发信号量（`this.release()`）。

### 8.3 插件入口签名：`apply(ctx, config)` 与配置传递

- `index.js`：`export function apply(ctx, config = {})`。Cordis 加载插件时把该行 `config` 作为**第二参数**传入；`apply` 用 `validatePluginConfig(config || {})` 生成 `runtime.pluginConfig`。
- 三层合并顺序（`lib/core/config.js` L253–257 `loadConfig`）：`DEFAULT_CONFIG` → 插件行 `config`（`pluginConfig`）→ 项目文件 `墨井/config.json`（项目文件覆盖插件行 config），合并后经 `normalizeConfig` 归一化夹紧。
- `cordis.patch.yml` 只 `- insert` 自身行与 8 条独立 `preset-inkwell-*` Loader 行，**不插入 `agent-preset-registry` 行、不覆盖 `agent-default-model` 等宿主已有行**；每条 Loader 行的 `id` 在 profile 内必须唯一（重复 `id` 是 Loader 行冲突，与下文的子代理 `DUPLICATE_AGENT_NAME` 是两回事）。

### 8.4 Cordis / preset scope 可见性（当前结构与待实测项）

- 当前挂载结构：
  1. 根行 `- id: inkwell, name: 'dsh-inkwell'`（由 `dsh.bundle.patch` 加载）在根 `ctx` 上调用 `apply`：注册 `systemPrompt.section` 三项（`inkwell:constitution` order 900、`inkwell:preferences` order 910、`inkwell:pointer` order 950）、`MODEL_TOOLS` 导出的全部模型工具、`COMMANDS` 导出的全部斜杠命令、`tools/pre-execute`/`tools/post-execute` 监听、`subagent/start|end` 租约绑定监听与 `ctx.tools.guard`。
  2. 8 个 `@deepseek-ai/dsh-agent-preset` 行的 `config.plugins` 列表里挂载 persona、`dsh-skill-filesystem`、`dsh-tool-skill`、`dsh-tool-fs`、`dsh-tool-fs-search`（chief 另挂 `dsh-tool-todo` 与 7 个 `dsh-tool-subagent`），**没有在 preset `plugins` 列表里重复挂载 `'dsh-inkwell'` 本体**（若同一插件在根与每个 preset 内重复 `apply`，同名工具/命令/section 可能重复注册报错或 guard 重复执行）。
- **关键未知（证伪第 7 条）**：根 `ctx` 上注册的 `ctx.tools.register` / `ctx.systemPrompt.section` / `ctx.commands.register` / `ctx.tools.guard` 对运行在 `preset-inkwell-*` 组合下的 agent **是否可见，取决于宿主 Loader 对 `dsh-agent-preset` 的隔离作用域策略，不能凭 Cordis 注释或直觉断言「一定可见」或「一定不可见」**。
- 处理纪律：W7 用真 Loader + 隔离 profile + 本地 mock LLM 实测 8 项可见性矩阵并回填下表。修复后实测结果：根注册的模型工具、`inkwell:constitution`/`inkwell:preferences`/`inkwell:pointer` 三节与 pre-execute/guard 对 preset agent 均可见并生效，因此**不需要**薄 preset 桥接入口；角色可见工具改由 preset 内 `dsh-tool-registry-native.allow` 裁剪，`tools/pre-execute`/`guard` 仍全局只注册一次。

W7 真宿主 8 项冒烟矩阵结果回填区（**2026-12-30 修复后复测**；通过项均来自 rc1/rc2 隔离环境真实 Loader + mock LLM，不触碰真实 profile）：

| # | 冒烟项 | W7 状态 | 证据/日志路径 |
|---|---|---|---|
| 1 | bundle 加载与 patch 叠加（宿主原 preset 行仍在） | **通过（0.4.0-rc.2 隔离 profile，脚本化 mock LLM）**：官方 CLI `plugin add` exit 0；根 Fiber state=2；模型工具注册；8 个墨井 preset 激活无 broken；根+8 preset 共 9 行由 patch 插入 | `本地验收记录 20261231/m0-e2e-report.json`、`m2-e2e-report.json` |
| 2 | 配置传递（patch 行 `config` 到 `apply(ctx, config)` 第二参） | **部分**：本轮以默认配置实测根插件/8 preset 的 `config`（含新增 fs-search/todo/registry 配置）可被宿主接受并生效；非默认 `config` 透传与 `墨井/config.json` 优先级未在宿主内单独复测，由既有单测覆盖 | 既有 `config`/`doctor` 测试；本轮 `facts.presets`（8 preset 无 broken） |
| 3 | 作用域可见性（墨井工具、`inkwell:constitution`/`inkwell:pointer`、writer 写守卫在 preset 会话内可见/生效） | **通过（0.4.0-rc.2 隔离真宿主，脚本化 mock LLM）**：8 角色根可见集=角色白名单；chief 27 / writer 16；脚本化 mock LLM 的 system 含铁律与指针；writer 的 `write` 被拒且章节未变；`inkwell_*` 模型工具直接调用全部成功并过宿主 render | `本地验收记录 20261231/m1-skills-e2e-report.json`、`m2-e2e-report.json`：`facts.visibility`、`facts.adapterLog`（`systemHasConstitution`/`systemHasPointer`）、`facts.modelWrite`、`facts.directToolOutputs` |
| 4 | 委派隔离（chief 7 个 `inkwell_<role>` 委派工具且 `agentPreset` 对应；角色 preset 无委派工具；`maxDepth:1`；无硬编码 `agentOptions`） | **通过（0.4.0-rc.2 隔离真宿主，脚本化 mock LLM）**：chief 根有 7 个委派且无其余角色委派；writer 根无委派；脚本化 mock LLM 委派→writer 子代理 16 工具=writer allowlist；`cordis.patch.yml` 委派行 `maxDepth:1`、无 `agentOptions` 由 parity 测试锁死 | `本地验收记录 20261231/subagent-e2e-report.json`、`m2-e2e-report.json`；`test/cases/role-policy-parity.spec.mjs`、`cordis-patch-mount.spec.mjs` |
| 5 | 真 preset 读写矩阵（writer/continuity/lint/architect/keeper 的 raw fs 与受控工具边界、旧版快照） | **部分通过（rc1/rc2）**：writer 真实管线读章节成功、复读 `墨井/memory`（read/grep/pipeline）被拒、grep 无 path 被拒、glob 限 chapters 允许、staging 写允许、write/edit/apply_patch 真相源/acks 被拒且字节未变；8 角色根白名单全部实测。其余角色逐角色业务写/旧版快照由全量单测与账本回归测试覆盖 | `本地验收记录 20261231/m1-skills-e2e-report.json`；单测 `test/cases/security-isolation.spec.mjs`、`test/cases/ledger-commit-integrity.spec.mjs` |
| 6 | 模型自批与越权防护（模型调 `inkwell_decision_record` / 伪造 `roleId` / 越界 `projectRoot`） | **部分**：writer 根不含 `inkwell_chapter_commit`（无法自批提交）；模型 write/apply_patch 被拒；本轮宿主未重跑独立自鉴权探针；伪造 `roleId`/越界 `projectRoot`/首调跨项目绑定由单测覆盖 | `test/cases/host-contract-fixes.spec.mjs`、`test/cases/security-isolation.spec.mjs` |
| 7 | 裁决与审校失败阻断（非 JSON / 缺 `findings` / `stopReason:'max-tokens'` → `review_failed` 阻断；CLI `ack` 与 sha/scope/`expiresAt` 校验；斜杠 `/inkwell-ack` headless 适配器） | **未在本轮宿主验收重测**（本轮不改裁决/审校链；既有功能与单测覆盖） | 既有审校协议单测（`test/cases/review-protocol.spec.mjs`）与全量测试套件 |
| 8 | mock LLM 驱动端到端写章闭环（`review_required` → `awaiting_author` 不晋升 → CLI `ack` → 受控提交 → 旧版快照 + 账本 revision +1 + 重跑 `INK-DUP-001`） | **部分**：mock 模型真实 write 拒绝、真实委派、13 工具真实输出 render 通过；0.2.1 m4 在隔离真实 Electron 中跑通 `inkwell_run_chapter` 受控编排（writer/continuity/lint 契约+题材+记忆+回执，候选留在 `awaiting_author`、未写生效稿），`review→ack→commit` 的宿主内模型全链仍未在真实宿主跑完（受控工具单测覆盖）；两阶段提交预检/回滚/重复提交幂等与坏 state/acks 由账本回归测试覆盖 | `本地验收记录 20261231/electron-real-commit.png`、`electron-real-gate.png`；0.2.1 `本地验收记录 20270101/m4-fixes-e2e-report.json`；`test/cases/ledger-commit-integrity.spec.mjs` |

### 8.5 配置口径（`strict` 与 `profile` 独立；`review`/`INK-GATE-COVERAGE` 放行规则）

- **两个正交维度**：
  - `strict`（阻断档，默认 `true`，`config.js` L21）：控制普通 `blocking` 是否保持阻断。
    - `strict: true`：未 ack 的 `blocking` → `verdict: 'block'`。
    - `strict: false`：非内部失败的 `blocking` 降级为 `review_required` 并标 `lenient: true`（`chain.js` L711–716）；**内部失败（`isInternalFailureFinding`，含配置损坏、审校协议失败等）永不因 `strict: false` 降级**（L740–745）。
  - `profile`（结构档，`profileOf` 由两个开关推导，`config.js` L162–170）：
    - `loose`（宽松）：`outlineContractStrict: false, heroJourneyRequired: false`（**插件加载与 `config` 未显式指定时的默认值** `DEFAULT_PROFILE = 'loose'`；`inkwell init` 新书默认写入 `standard`）；
    - `standard`（标准）：`outlineContractStrict: false, heroJourneyRequired: true`；
    - `enforced`（严苛）：`outlineContractStrict: true, heroJourneyRequired: true`；
- `partial`（非独立可选项，而是两个开关不对称组合 `outlineContractStrict: true && heroJourneyRequired: false` 的推导值）：显示名为 **`自定义（细纲阻断·阶段提醒）`**（`PROFILE_LABELS.partial`，`config.js` L74–79）。`inkwell config --profile partial` 不属于可选 `PROFILE_NAMES`，会报 `CONFIG_INVALID`（exit 1）；要得到该组合用 `--outline-contract=true --hero-required=false`。
- **`review` 与 `INK-GATE-COVERAGE` 在 `strict: true` 和 `strict: false` 下都必须作者 ack 才能晋升**：
  - `decideVerdict`（`chain.js` L241–247）只要还有未 ack 的 `review_required` 就返回 `'review'`；`canPromote = !localFailure && verdict === 'pass'`（L786），故 `canPromote` 必为 `false`。`lenient: true` 只是来源标记，**不改变「未 ack 不可晋升」**。
  - `INK-GATE-COVERAGE` 固定为 `review_required`（L769–777），即使 `strict: false` 也仅加 `lenient: true`（L779–781），仍需作者 CLI `ack --rule INK-GATE-COVERAGE --scope chapter --candidate-sha256 <当前稿SHA256>` 放行。兼容保留键 `requireFullCoverage` 不再控制是否升级（`config.js` L59–60 注释）。
- CLI 配置命令（`cli/inkwell.mjs` 的 `cmdConfig` 与参数解析）：
  - `inkwell config --profile <loose|standard|enforced>`；
  - `inkwell config --outline-contract=true|false`（只接受字面 `true`/`false`，非法值 `UNEXPECTED`，exit 1）；
  - `inkwell config --hero-required=true|false`（同上）；
  - `inkwell config`（不带开关）只读输出当前生效配置与推导出的结构档显示名。

### 8.6 Shell / PTC 旁路残余风险与信任边界

**防线分层（纵深防御，不夸大单层拦截率）**：

1. **第一层：preset 的 native 根注册表白名单（最强防线）**。8 个角色 preset 的 `plugins` 只做增量挂载，**不是白名单本身**；每个 preset 末尾挂 `role-tool-registry`（`@deepseek-ai/dsh-tool-registry-native`，`config.allow = allowedToolNamesForRole(role)`），同时仍不挂 shell/bash/pwsh 插件。角色会话的模型工具声明、实际调用与子代理继承都以该 `allow` 为准（rc1/rc2 实测 writer 16 项、chief 27 项，均与角色白名单逐项相等），宿主全局 `pwsh`/`subagent`/`subagent_fork`/`web_fetch` 不会进入角色会话。
2. **第二层：模型工具自鉴权 `assertModelToolAccess`（`index.js#assertModelToolAccess`）**。只要 `exec.agent` 存在（模型调用），按会话真实 `roleId` 查 `ROLE_TOOL_ALLOWLIST`；角色未知或工具不在该角色白名单内直接抛 `TOOL_ACCESS_DENIED`（fail-closed），**模型自报的 `args.roleId` 不参与鉴权**。
3. **第三层：`resolveEffectiveRoleId` 与 `resolveToolProjectRoot`（`project-context.js` L100–104、L165–200）**：
   - `exec.agent` 存在时直接忽略 `args.roleId`（返回会话解析出的角色），伪造 `roleId` 检索他人私有记忆视图无效；未知角色只拿最小公开投影（`projectForRole`）。
   - 会话首次调用绑定项目根后，后续传入越出绑定根的 `args.projectRoot` 直接抛 `PATH_DENIED`（L178–183）；并用 realpath/`assertRealInside` 防符号链接逃逸。
4. **第四层：模型永不自批**。`inkwell_decision_record`（`index.js#buildTools` 内）入参 schema 只有 `decisionId / accept / reason`，只往审计日志写 `kind: 'model-proposal', by: 'model'`，返回 `ackWritten: false`；即使调用方硬塞 `scope: 'project'` 或 `by: 'author'`，既不会写 `墨井/audit/acks.json`，也不会写 `story_design` 记忆。放行凭据只能由作者本人通过 CLI `inkwell ack` 或作者命令 `/inkwell-ack` 经 `issueAuthorAck`（`channel: 'cli'` 或命令通道）签发，且绑定 `candidateSha256`、`scope`（仅 `chapter` 或 `finding`）、`expiresAt`。
5. **第五层：raw fs / shell 守卫 `guardWriteIntent` + `guardRoleScope` + `guardShellCommand`**。即使上层工具面漏入写工具或 shell，仍受路径与命令拦截。

**已知残余风险（如实披露，不宣称绝对防住）**：

- **工具名分类覆盖范围有限**：`classifyToolKind`（`project-context.js` L52–60）只把正则名单内的工具名归类为 `shell` / `write` / `read`。宿主若提供名字不在名单内的执行器（如自定义代码运行器、MCP 写入工具、未知 `exec_*` 工具），会被归为 `'other'` 而绕过 `guardWriteIntent`/`guardRoleScope`。缓解：preset 不挂这些插件；作者不要在角色 preset 里自行加挂来历不明的写执行器。
- **Shell 命令文本启发式可绕过**：`guardShellCommand` 基于命令字符串正则与重定向/写动词分词匹配。base64/编码后的 PowerShell `-EncodedCommand`、环境变量拼接路径、先写脚本文件再间接执行（脚本内容里写真相源，而命令行只出现脚本名）等**不能 100% 被命令行正则识别**。缓解：角色 preset 不挂 shell；若作者手工给某角色开 shell，即视为信任该角色shell环境。
- **PTC 嵌套调用未验证**：PTC（Programmatic Tool Calling）场景下脚本内部通过嵌套 `exec` 发起子工具调用时，内层 `ToolExecution` 是否逐次触发外层 `ctx` 的 `tools/pre-execute`、是否携带完整 `exec.agent` 会话身份（`exec.parent` 链），标记为 **`UNVERIFIED (PTC nested exec)`**。在宿主实测确认前，不对 PTC 旁路做安全保证；最稳妥配置是角色 preset 不启用 PTC/代码执行插件。
- **非会话上下文调用**：`exec.agent` 不存在时视为作者侧/宿主内部可信调用（CLI、斜杠命令 handler、测试直连），`resolveRoleIdCore` 允许读显式角色参数、`resolveToolProjectRoot` 允许指定 `projectRoot`。因此 CLI 作者命令与斜杠命令入口必须只暴露给作者通道，不能作为模型工具转发（模型工具注册表 `MODEL_TOOLS` 与斜杠命令 `COMMANDS` 严格分离，斜杠命令不作为模型工具暴露）。

### 8.7 七条已证伪说法（禁止当成 bug 写进代码或提示词）

| # | 原说法 | 证伪结论 | 精确证据 |
|---|---|---|---|
| 1 | `outputSchema` 在 `0.3.0-rc.4` 已移除 | **假**。`0.3.0-rc.4` 与 `0.3.0-rc.5` 仍有 `outputSchema` 与 `structured`；`0.4.0-rc.1` 与 `0.4.0-rc.2` 才移除 | 8.1 表四个 tag `types.ts` L144/L191/L248 vs L139–144/L150/L228；`gh api` raw 原文 |
| 2 | `await activation.result` 之后常驻子代理永久泄漏槽位 | **假**。自然结束的 local activation 由宿主 `watchLocalSettlement` 观察 `agent.whenIdle()` 并在结算后 `close(...)` → `finishDisposal(activation, false)` → `activation.releaseSlot()` 自动释放；非本地（external）activation 也在 `result.then(finish, finish)` 中关闭；启动失败回滚 `rollbackUnpublished` 同样 `releaseSlot()`。墨井侧超时也显式 `activation.dispose()` 且清 timer、释放并发信号量 | 上游 `dsh-v0.4.0-rc.1` [manager.ts#L1195](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.1/packages/subagent/subagent/src/manager.ts#L1195)（`watchLocalSettlement` 入口）、[manager.ts#L1222](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.1/packages/subagent/subagent/src/manager.ts#L1222)（自然结算 `close` → `finishDisposal`）、[manager.ts#L1328](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.1/packages/subagent/subagent/src/manager.ts#L1328)（`releaseSlot()`）、[manager.ts#L1164](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.1/packages/subagent/subagent/src/manager.ts#L1164)（`accept` 启动即挂结算观察）；墨井 `dispatcher.js` L556/L560/L563 |
| 3 | `deepseek-flash` 或 `reasoningEffort: 'max'` 是非法枚举值 | **假**。`agentOptions` 支持 adapter-owned `reasoningEffort` 与 `model`，具体取值是否可用取决于 provider 与模型目录；`deepseek-flash` 之类模型名若不在 provider 目录会解析失败（同理 `deepseek-account` 未登录时解析失败）。真正的问题是**插件硬编码覆盖用户模型路由、一刀切 `reasoningEffort: 'max'` 拉高成本、或把未登录 provider 写死为默认**。墨井默认不硬编码 `agentOptions`：仅当 `job.agentOptions` 或 `config.subagentModelOverrides[role]` 显式提供时才透传（`dispatcher.js` L490–495），由作者配置决定模型与推理档位 | 上游 `tool-subagent` README `agentOptions` 契约；`dispatcher.js#dispatchOne`；`role-policy-parity.spec.mjs` 锁死 `cordis.patch.yml` 无 `agentOptions` |
| 4 | `systemPrompt.section` 不支持 `interpolate / replacement / retirement` | **假**。原生支持这三个字段；需要防模板变量插值时必须显式 `interpolate: false` | Context7/官方 `contributing-system-messages.md`（R1）；墨井 `index.js#apply` 已实传这三字段 |
| 5 | `allowedAgentPresets` 不在 `tool-subagent` 的 Config 中 | **假**。`allowedAgentPresets` 是 `@deepseek-ai/dsh-tool-subagent` 的合法配置字段（仅 in-process `spawn` 支持，且必须包含 `agentPreset`）；但 **`persona` / `toolFilter` 不是 `tool-subagent` 的 Config 字段**（persona 属于 `dsh-persona` 插件行），不要混写 | 上游 `packages/subagent/tool-subagent/README.md`（R/A0.7）；墨井 `cordis.patch.yml` 的 `dsh-tool-subagent` 行仅使用合法字段 |
| 6 | 普通本地 `cwd` 设为项目根必抛 `EXEC_HOST_CWD_UNSUPPORTED` | **假**。该检查只在配置了**非本地** `delegatedPolicies.execHosts.host` 且委派请求 `cwd` 与该执行主机 cwd 不同时触发；普通本地 `cwd: projectRoot`（或本地 spawn）不抛此错误。不要在代码里为规避该错误而删掉合理的 `cwd` 传递 | 上游委派 cwd 校验源码/文档复核；`dispatcher.js#dispatchOne` 正常传 `cwd` |
| 7 | 根 `ctx` 注册的工具 / section / guard 对 preset agent **一定可见**（或**一定不可见**） | **已实测（rc1/rc2，2026-12-30 修复后；2027-01-01 0.2.1 以 13 工具/3 section/19 槽位复测）**：根注册的模型工具、`inkwell:constitution`/`inkwell:preferences`/`inkwell:pointer` 三节、pre-execute/guard 对 preset agent 均可见并生效；工具可见集由 preset 内 `dsh-tool-registry-native.allow` 裁剪。修正旧注释：`tools.visible(scope)` 是 scoped 注册层视图，不应用根插件 `allow`，不能当作模型声明集 | 本节 8.4；`本地验收记录 20261231/m1-skills-e2e-report.json`、`m2-e2e-report.json`（`facts.visibility`、`facts.adapterLog`）；0.2.1 `本地验收记录 20270101/m4-fixes-e2e-report.json` |

> 另附名称与 id 易混点：`DUPLICATE_AGENT_NAME`（上游 `names.ts` L76、L94–98，`https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.1/packages/subagent/subagent/src/names.ts#L94`）指的是**同一创建者（父 agent）名下兄弟子代理的 `name` 重复**（名称在兄弟间唯一，路径为 `父名/子名`；省略 `name` 时自动分配 `agent-1`、`agent-2` 空闲名）。它与 Loader 行 `id` 重复、工具名重复、`commands.register` 同名抛错是**不同层面的冲突**。墨井 7 个委派工具的 `toolName` 各自唯一，派单 `label` 与 `name` 分离处理，不主动制造同名兄弟冲突。

### 8.8 文学方法论归属纠错（`INKV5-020`，与 `references/hero-journey.md` 一致）

| 对象 | 正确归属与口径 | 常见误传（禁止写入提示词、角色 persona 或细纲说明） |
|---|---|---|
| 麦基著作边界 | 罗伯特·麦基（Robert McKee）的著作是 **《故事》（*Story*）、《对白》（*Dialogue*）、《人物》（*Character*）** | 把《故事写作大师班》算成麦基著作 |
| 《故事写作大师班》 | **约翰·特鲁比（John Truby）** 的 *The Anatomy of Story*，**非麦基著作** | 写成「麦基《故事写作大师班》」 |
| 英雄之旅阶段数与编号 | 坎贝尔《千面英雄》（Joseph Campbell, 1949）单体神话循环为 **17 阶段**，按启程 5 / 启蒙 6 / 归来 6 即 **`5-6-6`**；沃格勒《作家之旅》（Christopher Vogler, 3rd ed. 2007）为 **12 阶段**，按第一幕 5 / 第二幕 4 / 第三幕 3 即 **`5-4-3`**。**两套编号不可混用**：运行期 `HERO_STAGES` 与门禁阶段 id 只用 Vogler 12 阶段 id；沃格勒强调十二阶段是一张**灵活地图**（可省略、可调序、可合并），幕边界不作门禁判据 | 把 Campbell 的 17 阶段序号与 Vogler 的 12 阶段序号混在一张表里，或把 12 阶段写成不可省略的僵硬公式 |
| 三幕结构源流 | 三幕三段式源自古希腊（**亚里士多德《诗学》**），后有**弗赖塔格**（Gustav Freytag）五幕金字塔；**悉德·菲尔德**（Syd Field）的贡献是把三幕系统化建构为银幕剧本范式（建置/对抗/结局 + 情节点 I/II），规范称 **「菲尔德银幕三幕范式」** | 写成「三幕结构是菲尔德发明的」或「菲尔德提出三幕三段式起源」 |
| 斯奈德节拍数与「九节拍」 | 布莱克·斯奈德（Blake Snyder）《救猫咪》是 **15 节拍**（Save the Cat!，亦称 **BS2 十五拍**）；「**九节拍**」仅作通用节拍术语使用，不附会未核实的人名归属。菲尔德银幕三幕范式 / BS2 / 九节拍只作细纲层可选副轴，不与沃格勒 12 阶段混编号 | 写成「斯奈德九节拍」或「九节拍是某某人首创」 |
| 结构机械层 vs 文学语义层 | 机械层（零 token）只校验**声明层**（阶段合法、`order` 一致、同轨回退/跳阶提醒）；「转折是否在正文真实发生、期望与结果落差与价值电荷翻转是否成立」属于**语义判断**，交给带逐字 evidence 的审校与作者裁决；审校允许输出 `Unknown` 且证据不足时不得硬猜 pass（见 `references/hero-journey.md` L35–38） | 宣称静态规则能 100% 判断麦基式场景价值转变或取代作者文学裁决 |

---

## 第九部分：0.2.1 打磨验收记录（2027-01-01）

> 本轮范围见 `.trae/documents/墨井全面修复与打磨计划.md`（WP0–WP6，审计项 A-01~A-09 / B-01~B-12 / C-01~C-10 / M-01~M-12）。以下均为已在隔离环境真实运行得到的证据；未运行项不计 PASS。

| 门禁/验收 | 0.2.1 结果 | 证据 |
|---|---|---|
| 客户端构建与产物校验 | `build-client` 写出 `lib/client.js`，`verify-client-bundle` 通过（要求仅 `react`、`react/jsx-runtime`，含 CSS） | `scripts/build-client.mjs`、`scripts/verify-client-bundle.mjs`；包内 `lib/client.js` |
| 角色策略同步 | `sync-role-policy --check` 通过（presets、7 契约、7 角色提示词、`cordis.patch.yml` persona 区块一致） | `scripts/sync-role-policy.mjs --check` |
| 全量单测与 parity | **341 passed / 0 failed / 0 filtered**；对 WP0 基线（296 条）parity 通过，10 条迁移均匹配 | `<临时目录>`、`test/test-migrations.json` |
| 真实 Electron 脚本化验收（M-lane m4） | 通过：真实 `DeepSeek Harness.exe` 0.4.0-rc.2 + 隔离 `DSH_HOME`；8 个墨井 preset 无 broken；`--sub-genre 刑侦探案悬疑` 落盘；方案对话页渲染真实 user/assistant 消息且过滤宿主注入；`inkwell_run_chapter` 受控编排 3 子代理均注入契约块/路径映射/题材包/记忆块/回执与命名规则，租约 `released/outcome=ok/receiptValid=true/releaseReason=subagent-end`；候选停在 `awaiting_author` 且未写 `chapters/chapter-01.md`；doctor 全部外部技能引用已解析、派单运行态 0 活跃/3 留痕/0 失败 | `本地验收记录 20270101/m4-fixes-e2e-report.json`、`m4-out/electron.log`、`m4-conversation.png`、`m4-pipeline.png`、`m4-overview.png` |
| H-lane 真实模型（DeepSeek 官方 API） | **通过（2027-01-01，退出码 0，`failures: []`）**：隔离 Electron + `deepseek-official/deepseek-chat`，1 会话 ≤2 子代理（writer/continuity）；方案对话页渲染真实用户/助手消息；会话落盘含契约块、触发记忆块与题材包引用，writer 真实调用 `skill` 读取 `刑侦探案悬疑.md`；两条派单租约均 `state=released/outcome=ok/receiptValid=true/releaseReason=subagent-end`，`promptBytes` 5032/5038、`contractBlockBytes` 2897/3050、`memoryBlockBytes` 103、题材包路径正确；`inkwell_gate_check` 输出可读（`判定：block` 正确阻断未放行稿）；未写入 `chapters/chapter-01.md`；日志无错误。首轮因真实模型把 `evidence` 输出为数组触发 `receipt-invalid`，据此在回执契约尾注与 continuity/lint 提示词中明确「`evidence` 必须是单个字符串，禁止数组/对象」，复跑通过 | `本地验收记录 20270101/h-lane-real-model.mjs`、`h-lane-report.json`、`h-lane-out/electron.log` |
| desktop profile 重装 | 已移除 0.2.0、安装 `dsh-inkwell-0.2.1.tgz`，`dsh plugin --profile desktop list` 显示 `dsh-inkwell@0.2.1` | `<DSH_HOME>/profiles/desktop/package.json`、`node_modules/dsh-inkwell/package.json` |
| 多 Agent 黄金评测（M-08） | lane m 确定性评测 **15/15 通过**（G1 3/3、G2 6/6、G3 6/6）；lane h 真实模型验收由同一运行器通过，作为趋势基线仅记录不新增阻断门 | `本地验收记录 20270101/eval-report-m.json`、`h-lane-report.json`；`test/eval/multi-agent-golden/{G1,G2,G3}.json`；`test/cases/multi-agent-eval.spec.mjs` |

### 9.1 多 Agent 评测基线（G1–G3）

- **G1 派单契约与题材注入**（3 例）：writer/continuity/lint 的委派 prompt 必含角色契约块、路径映射、题材样式包与回执格式；`<题材>` 展开无双前缀。
- **G2 回执协议与审校接地**（6 例）：`parseReviewReceipt` 合法/非法/`Unknown`→`review` 映射；`parseSubagentResult` 文本 JSON 提取与 `stopReason` 校验。
- **G3 所有权、去重与预算护栏**（6 例）：staging 角色前缀所有权矩阵；跨 reviewer findings 去重并保留 `reviewers[]`；单章派单预算超限返回结构化错误。
- **lane m**：`node scripts/eval-multi-agent.mjs --lane m --out <eval-report-m.json>`，零网络确定性，已纳入 `test/run.mjs`（`multi-agent-eval.spec.mjs`）；本次基线 **15/15**。
- **lane h**：`node scripts/eval-multi-agent.mjs --lane h` 需 `DEEPSEEK_API_KEY`，委托 `h-lane-real-model.mjs` 真机运行，报告仅作趋势基线（本次 H-lane 通过：2 子代理、回执合法、skill 读取、gate 可读、未写生效稿）。
