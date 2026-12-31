# 墨井浏览器工作台（dsh-inkwell v0.2.1）

这份文档说明新增的宿主原生 Web UI：入口、数据通道、安全不变量、构建方式与验证记录。界面代码在 `client/`，预构建产物为 `lib/client.js`（**不入库**，由 `npm run build` 或安装时的 `prepare` 生成；宿主不编译 TS/JSX）。

> **数字口径说明**：本文出现的测试/验收计数均标注日期，属**当时的历史记录**；当前门禁结果以仓库 `README.md` 与本轮提交说明为准。v0.2.1 起工作台为 **7 个页签**（新增「成书阅读」）、模型工具 **13 个**、斜杠命令 **14 个**。

## 1. 用户可见入口

| 入口 | 宿主槽位 / 服务 | 组件 |
|---|---|---|
| 左侧栏「墨井工作台」 | `sidebar.panellist`（id `inkwell`）+ 同 id 的 `main`（keyed `inkwell`） | `Workbench` |
| 工作台页签：总览 / 章节流水线 / 成书阅读 / 结构与设定 / 账本·记忆 / 角色与委派 / 方案对话 | 组件内 store（`useSyncExternalStore`） | `OverviewPage` / `PipelinePage` / `ReadingPage` / `StructurePage` / `LedgerMemoryPage` / `RolesPage` / `ConversationTab` |
| 右侧「墨井创作助手」 | `ctx.sidebarRightTabs.register({id:'dsh-inkwell', kind:'inkwell', guide:[…]})` + `sidebar.right.pane.tab`（key `dsh-inkwell`） | `AssistantPanel` |
| 会话标题栏「墨井」按钮 | `conversation.session.header.actions`（id `inkwell`） | `HeaderButton` |
| 设置 →「墨井」 | `settings.section`（id `inkwell`）+ `settings.section.icon`（同 id） | `SettingsPage` |
| 13 个模型工具的结果卡片 | `tool.call.toolview`（key = wire 工具名） | `ToolCard` |

共注册 **19 个槽位**：左侧入口、工作台 main、右侧 tab body、标题栏按钮、设置 section、设置 icon（6 个静态注入）与 13 个工具卡片。右侧 tab 类型单独注册 1 次。工作台、设置、助手、工具卡片分别把 `ctx.remote` 注入组件；动作（打开面板、打开设置、打开助手、填入输入框）通过模块级 `appActions` 调用 `ctx.layout` / `ctx.uiWorkspace` / `ctx.settingsNavigation` / `ctx.sidebarRight` / `ctx.sessions` / `ctx.conversation`。组件本身不接触业务服务。

图标是内联 SVG；CSS（`client/inkwell.css`）只使用宿主 `--dsw-*` 令牌，全部类名 `ik-` 前缀，内嵌到 bundle 的 `meta().stylesheets`，不引用外部字体/图标/CDN。

## 2. 数据通道：官方命令通道的 `--ui` 内模式

浏览器只通过官方 `ctx.remote.commands.execute(sessionId, line, [])` 调用：

```
/inkwell --ui {"op":"…", …}
```

`--ui` 是既有 **14 条斜杠命令之一 `/inkwell`** 的内部模式，不是新增命令；`COMMANDS` 常量与 `apply` 注册的命令总数保持 **14**（既有契约测试锁定数量，不新增桥接命令、不进模型工具表/角色白名单）。宿主返回 `CommandExecution.result`；`text` 是统一信封 `{ok:true,data}` 或 `{ok:false,error:{code,message,details?}}`。`kind:'error'` 也可能携带结构化错误信封。代码在 `lib/ui/bridge.js` 的 `runUiBridge`；客户端在 `client/logic/bridge.js` 做传输/信封/错误映射。

`--ui` 的入口仍由 `resolveCommandRoot` 按会话绑定解析项目根，**不接受客户端传入任意 root**。每次 bridge 查询在 Node 侧用当次 invocation 重新解析根；浏览器不持有 `fs`。

### 2.1 操作（op）清单

| op | 作用 | 主要返回 / 约束 |
|---|---|---|
| `context` | 会话绑定根、是否 story、角色、配置摘要、账本状态、acks 损坏、待裁决提案数 | `{projectRoot, storyOk, roleId, config, configError, configParseError, ledger, acksCorrupt, pendingProposals}` |
| `overview` | 作品标题、章节、待放行候选、最近运行、revision | 不返回正文全文；候选缺省仅 `awaiting_author` |
| `doctor` | `runDoctor` + 格式化报告 | `{report, text, healthy, warnings}`；只报告不安装 |
| `structure` | `inspectStructure` + 12 阶段表 | 只读；`required` 可显式覆盖配置口径 |
| `roles` | 角色策略事实源（`lib/core/role-policy.js`） | 8 角色、工具白名单、写集/读集、chief 委派 7 项、视图映射 |
| `ledger` | state / mirror diff / deltas / audit 计数 / postOps / 追踪状态摘要 | `state.json` 损坏时 `state.corrupt=true` |
| `audit.recent` | 最近 gates/decisions 审计（紧凑化，不返回凭据原文） | `{decisions, gates}`，默认 40，最多 200 |
| `clues` | `buildDepGraph` 的线索 / 时间线 / 必写场景 / 读者已知 / 隐藏 / 角色 / 英雄之旅 | **来源是细纲 front matter**，不是 state.json |
| `memory.search` | `listRecords` + 角色可见性提示 | 作者视图显示全部；`visibleToCurrentRole` 为提示不用于隐藏 |
| `memory.proposals` | 扫描 `.inkwell/work/<role>/memory-proposals/*.json` + 审计裁决状态 | pending/approved/rejected/invalid |
| `memory.decide` | **受控写**：作者裁决记忆提案 | `decision=approve` → 既有 `extractMemory` 写入 + `decisions.log` 审计；`reject` → 只记审计；已裁决抛 `MEMORY_PROPOSAL_DECIDED`；不写 `acks.json` |
| `pack` | `buildDepGraph` + `packTaskPackage`（只读） | tokens/budget/withinBudget/omissions/任务包文本/统计 |
| `gate` | `buildGateInput` + `evaluate`（只写门禁审计） | verdict、findings、逐步 `stepStatuses`、是否仅提交口径等 |
| `submit` | `submitChapter` 候选闸 | 正常返回 `{ok:false,status:'awaiting_author',verdict,candidateId,findings}`（信封成功，仅产候选，不写生效稿）；`block`/`unavailable` 返回对应状态 |
| `ack` | 复用 `/inkwell-ack` handler（`issueAuthorAck`，by=author） | 业务失败在 `data.ok=false`；客户端 `callAuthorAck` 会抛为 `BridgeError`；**绝不直接改 acks.json** |
| `commit` | 复用 `/inkwell-commit` handler（`commitApprovedRun`） | 返回 `{ok,status,revision,errorCode,findings,rollback,rolledBack,warnings,text,…}`；revision 冲突不静默覆盖 |
| `config.get` | 读配置 + SHA-256 + 生效值 | `{file,exists,sha256,data,parseError,effective,profile,profileLabel,sources,editableKeys}` |
| `config.save` | 安全字段 patch 或 profile，带 `expectedSha256` CAS | 只允许 `EDITABLE_CONFIG` 的 16 个字段；`CONFIG_CONFLICT` 拒绝覆盖 |
| `files.list` | 受限目录的元数据列表（含 `relativePath`/`size`/`mtimeMs`） | 白名单：`大纲`、`设定`、`characters`、`chapters`、`正文`、`plot`、`continuity`、`参考资料`、`.inkwell/staging`、`.inkwell/candidates`（含其子目录）；跳过符号链接；拒绝越界 |

文件**内容**预览不走上表：结构页使用官方只读 `ctx.remote.workspaceFiles.read(sessionId, {path}, {offset, limit})`，浏览器不碰 Node `fs`。`files.list` 只提供目录清单/元数据（workspaceFiles 没有 mtime 信号）。

### 2.2 配置白名单（`EDITABLE_CONFIG`；客户端 `client/logic/config-model.js` 同构）

- 布尔：`strict`、`outlineContractStrict`、`heroJourneyRequired`、`scoutWebEnabled`
- 枚举：`collaborationMode` ∈ `ai-draft | co-write | author-draft`
- 数字：`taskPackBudgetTokens`（500–200000）、`maxParallel`（1–8）、`ackTtlHours`（1–8760）、`heroMaxStageJump`（1–12）、`memoryBudgetBytes`（256–1048576）、`activeClueLimit`（0–500）、`priorChapterTailChars`（0–20000）、`triggerBlockTopK`（0–50）、`triggerBlockBytes`（0–65536）、`residentBlockBytes`（0–65536）、`wordCountTolerance`（0–0.5，非整数）

`root` / `proseDir` / `maxDepth` / `cliAutoDetect` / `requireFullCoverage` **不在**可编辑白名单。表单只提交差异 patch；profile 切换提交 `profile`（`loose|standard|enforced`）。保存失败中的 `CONFIG_CONFLICT` 会保留草稿并提示重新读取；不会自动覆盖。

### 2.3 记忆提案裁决（新增受控后端）

`lib/memory/proposals.js`：

- `listMemoryProposals(root)`：读取 `.inkwell/work/<role>/memory-proposals/*.json`，结合审计记录产生 `pending / approved / rejected / invalid`；无效 JSON/schema 的提案保留可见但不可批准。
- `decideMemoryProposal(root, {proposalId, decision, reason, by:'author', channel})`：理由必填；批准调用既有 `extractMemory`（与章节 commit 同源的 validateRecord / 冲突 / 幂等写入），并写受保护 `墨井/audit/decisions.log` 的 `memory-proposal-decision` 记录；驳回只写审计。
- `collectMemoryProposals`（`lib/orchestrator/pipeline.js`）会跳过已裁决提案，避免后续提交重复抽取或无视作者驳回。

裁决不是 `ack`：不写 `acks.json`，不产生候选放行凭据。

### 2.4 工具结果摘要（`presentationMeta`）

`lib/ui/tool-meta.js` 为 13 个工具生成安全摘要 `{v:1, tool, …}`（仅状态/计数/短标识，不含正文、任务包全文、报告全文、记忆全文或凭据），`index.js` 在工具 `output` 声明处挂接 `presentationMeta`；`lib/core/define-tool.js` 的本地兜底也会把该投影保留在 `output.presentationMeta`。宿主将其持久化到 `tool/result.meta`，浏览器工具卡片通过 `block.meta` 读取并只接受 `v===1 && typeof tool==='string'` 的对象。无 meta 的旧结果/失败调用回退为通用摘要+错误文本，不伪造成功。

## 3. 页面与状态

- **总览**：体检、配置摘要、待放行候选、最近运行、待裁决提案数；非 story 根目录给出 `/inkwell-init` 引导但仍允许体检。`doctor` 失败/警告、镜像不一致、配置或账本/acks 损坏都有独立告警。
- **章节流水线**：五步——教材包 → 门禁自检 → 提交正文候选 → 作者放行 → 受控提交。每步单独忙碌/错误状态；展示 `stepDefinitions` 与逐步状态、findings（阻断/需裁决/建议/已放行）、拒绝原因、ack 签发结果（规则/范围/有效期）与 commit 结果（revision/冲突/回滚/幂等）。acks 损坏禁 ack、账本损坏禁 ack/commit、配置不可用禁写；前端按钮保护只是体验，真正的保证在后端（同一 handler + 门禁 + CAS）。
- **结构与设定**：英雄之旅 12 阶段（可切换 required 口径）、阶段卡表、缺失/非法/未声明、findings；受限目录浏览（`files.list`）与 `workspaceFiles.read` 分页预览（每次 400 行，可继续加载）；“让 AI 修订”只把受控 prompt 填入会话输入框并切回会话，不自动发送。
- **账本·记忆**：账本（state/mirror/deltas/postOps/追踪摘要）、伏笔与时间线（按章加载依赖图，注明来源是细纲而非 state.json）、审计（最近 gates/decisions，原始条目折叠）、记忆与提案（作者视图 + 角色可见性、提案批准/驳回 + 必填理由）。
- **角色与委派**：8 角色策略卡（当前会话角色高亮）、chief 7 项委派矩阵、预设显示名来自 `remote.agentPresets.list()`；子代理列表使用宿主会话列表（`parentId = 当前会话`），不自建目录。
- **成书阅读**：连贯阅读生效稿与待裁决候选稿（侧栏目录、章节下拉、上一章/下一章、滚动进度实时保存与恢复、字体/字号/行高/主题/版心设置）、已读完章节专属列表（状态徽标、最后阅读时间、进度、批量标记与导出、查看源文件、填入修订指令）、Markdown 导出（整本/所选/当前，逐章进度与下载入口）。
- **右侧助手**：项目/角色/账本/结构摘要、快捷入口、下一章快捷指令（`/inkwell-write N`、按流水线推进提示、查看伏笔/流水线）、待放行候选；只把 prompt 填入编辑器。
- **设置**：方案按钮、安全字段表单（开关/枚举/数字）、逐字段校验、差异预览、CAS 保存、CONFIG_CONFLICT 保留草稿与重新读取、只读路径字段、SHA/来源信息、非 story / 配置损坏禁用保存。
- **工具卡片**：标题/完成/失败/准备状态、meta 行、失败原因、打开工作台对应页签。

统一约定：加载中不会显示假 0（未知值用 `—`）；错误通过 `BridgeError` 显示代码+消息；没有会话或非 story 时给出空态与下一步；所有写操作在成功后按需刷新 shell 上下文与对应查询。

## 4. 客户端文件与构建

```
client/
├── index.jsx                入口：inject / apply、19 个槽位、tab 类型、appActions
├── locales.js               注册 locale 命名空间 inkwell-ui（zh/en 外壳字典）
├── inkwell.css              界面样式（仅 --dsw-* 令牌；ik- 前缀）
├── logic/                   零依赖纯逻辑：bridge / config-model / state / paths / tool-meta / nav / reading
└── ui/                      Common / Chrome / Workbench / 7 个页面 / ReadingReader / AssistantPanel / SettingsPage / ToolCard
scripts/build-client.mjs     esbuild → lib/client.js（CJS + __ModuleLoader__.load 包装 + 内嵌 CSS meta）
scripts/verify-client-bundle.mjs  产物契约校验（shared external、无 node 内建、无第二份 React、关键注册/文案存在等）
scripts/client-externals.mjs      宿主共享模块清单（零依赖；构建与校验/测试共用，未安装 devDependencies 也能校验产物）
```

- **依赖**：`devDependencies` 为 `esbuild@0.28.2`、`react@19.3.1`、`react-dom@19.3.1`（仅构建/渲染冒烟）；**不新增 runtime `dependencies`**。
- **共享模块 external**：`react`、`react/jsx-runtime`、`react-dom`、`react-dom/client`、`@tanstack/react-virtual`、`@deepseek-ai/cordis`、`zod`、`@deepseek-ai/dsh-client-store`、`@deepseek-ai/dsh-client-ui-slots(/client)`、`@deepseek-ai/dsh-client-ui-primitives(/client)`、`@deepseek-ai/dsh-client-ui-dockkit(/client)`。当前产物只 require `react` 与 `react/jsx-runtime`。
- **`package.json`**：新增 `version 0.2.0`、`exports{"./client":"./lib/client.js"}`、`dsh.client{platform:"web", inject:[…]}`、`devDependencies`；`files` 仍包含 `lib`，因此 `lib/client.js` 自动随包。`client/` 源码、`scripts/`、`test/`、`devDependencies` **不进入** npm 包。
- **构建**（需要先安装 devDependencies）：

```powershell
npm install
node scripts/build-client.mjs            # 生成 lib/client.js（minified）
node scripts/build-client.mjs --debug    # 可选：不压缩，便于定位
node scripts/verify-client-bundle.mjs    # 校验产物与 package.json 契约
```

构建已挂成 npm script（`npm run build`），并在 `prepare` 阶段自动执行；`lib/client.js` **不入库**（见 `.gitignore`）。从 git 安装时由 `prepare` 生成，从 tgz 安装时由打包流程生成。

- **注入**（`client/index.jsx`）：Cordis 服务 `slots`、`locale`、`remote`、`remote:commands`、`remote:workspaceFiles`、`remote:agentPresets`、`layout`、`sessions`、`sidebarRight`、`sidebarRightTabs`。远端子服务必须单独声明（宿主按 `remote:commands` 等名称跟踪；只在 `dsh.client.inject` 里列包不够）。`dsh.client.inject` 仍按包声明，使对应客户端行在宿主中先加载。
- **打开助手**：从全局面板切到会话时，先尝试 `sidebarRight.openTabIn(sessionId,'inkwell')`，再 `uiWorkspace.openSession(sessionId)` 并等待约 350ms，然后 `sidebarRight.openTab('inkwell')`；标题栏按钮在已显示会话中直接 `openTab`。
- **语言**：槽位标签/标题注册了 zh/en 字典；工作台主体文案目前为中文（未接入逐文案动态切换），这是后续可改进项。

## 5. 测试

新增测试（零依赖；有 devDependencies 时额外执行真实 React 服务端渲染冒烟，未安装时自动降级）：

- `test/cases/ui-backend.spec.mjs`（7）：`/inkwell --ui` 只注册 12 条命令、doctor/overview/structure/roles/ledger/clues/files.list、损坏状态、配置 CAS 与非法字段、记忆提案批准/驳回/已裁决跳过、pack/gate/ack/commit 桥接映射、presentationMeta 摘要与注册。
- `test/cases/ui-client-logic.spec.mjs`（7）：命令桥与错误、路径安全、配置模型与后端 EDITABLE_CONFIG 逐字段一致、状态/门禁展示、工具摘要校验、导航 store/locale、**JSX 组件/标识符导入完整性静态扫描**。
- `test/cases/ui-client-bundle.spec.mjs`（6）：产物契约、ModuleLoader 加载、17 槽位与选项、单个槽位失败隔离、appActions 接线（含 openAssistant 时序、insertPrompt 成功/blocked/preserved/缺失服务）、真实 React SSR 渲染工作台/工具卡/设置/助手/按钮/图标（有 devDependencies 时）。

验证结果（2026-12-30，本机）：

- 全量 `node test/run.mjs --reporter json`：**passed 286 / failed 0 / filtered 0 / importFailures 0**（既有 266 + 新增 20）。
- `node scripts/sync-role-policy.mjs --check`：通过（0 差异）。
- `node scripts/check-test-parity.mjs --baseline … --current … --migrations test/test-migrations.json`：`ok:true`，既有 140 条基线用例全部保持通过，匹配 6 条 migrations。
- `node scripts/verify-client-bundle.mjs`：通过（产物约 191 KB，含 CSS；只 require react / react/jsx-runtime）。
- `npm pack`：`dsh-inkwell-0.2.0.tgz`，91 个文件、约 419 KB（解包约 1.3 MB）；包含 `lib/client.js`、`lib/ui/*`、`lib/memory/proposals.js` 与 `docs/UI.md`，不含 `client/`、`scripts/`、`test/`、`node_modules`。

## 6. 真实 web profile 界面验收记录

环境（全部隔离，不触碰真实 `~/.dsh` 或 app.asar）：

- rc2 CLI `dsh 0.4.0-rc.2`；`DSH_HOME`、`HOME`、`APPDATA`、`LOCALAPPDATA` 等全部指向 `<临时目录>`。
- `dsh plugin --profile web add dsh-inkwell-0.2.0.tgz --prefer-offline` 安装成功；`dsh --profile web --no-open --port 0` 启动。
- 全部验收证据与脚本：`<临时目录>`（`shots/` 截图、`step*.json`、`pw/` Playwright 脚本、`web-out.log` / `web-err.log`）。
- Chrome（系统 `C:\Program Files\Google\Chrome\Application\chrome.exe`）headless + Playwright 1.66.1；viewport 1480×960；每个脚本只操作隔离 profile。
- **只用于验收的注入**（不属于插件、不随包发布）：(1) 设置 `SSH_CONNECTION` 让宿主自适应目录选择器选择应用内「选择文件夹」（否则会选择本机 OS 文件夹对话框，headless 无法操作）；(2) `--patch` overlay 注入一个本地 mock LLM adapter（`web-mock.mjs`），默认模型指向它；**没有调用任何真实模型 API**。mock 只在收到包含 `UI_TOOL_CARD_TEST` 的提示时发一个真实的 `inkwell_doctor` 工具调用，用来验证工具卡片；其余返回固定文本。
- 合成故事：`web-env/story`（题目《雾港试炼》），通过 `cli/inkwell.mjs init` 初始化，加入 2 份带阶段卡的细纲、1 章生效稿、1 份 staging 草稿、1 条正式记忆、1 条待裁决记忆提案。

在真实浏览器中实际验证并通过的路径（均有截图 / JSON 记录；浏览器控制台 error/warning = 0，pageerror = 0，失败请求 = 0，>=400 响应 = 0）：

1. **模块加载**：`window.__DSH_BOOT__.entries` 中有 `{id:'dsh-inkwell', url:'plugins/??dsh-inkwell/client.js&rev=…', inject:[…]}` 模块行（`rev` 为宿主计算的模块摘要），左侧栏出现「墨井工作台」，右侧助手有 guide 入口，标题栏有「墨井」按钮（`window.__DSH_BOOT__` 由宿主按包注入）。
2. **工作台**：总览从真实 `/inkwell --ui` 读取：标题《雾港试炼》、1 章、待放行候选、待裁决提案 1、revision 0、体检健康/契约 7/7/结构就绪 2/12/账本镜像有差异/凭据 0 等；告警横幅与页签都正确。
3. **流水线**：pack 681/12000 tokens；gate 返回阻断（真实 INK-DEP-001：必写场景未落地）与 7 条 findings、12 步状态；直接提交被拒绝并显示原因；补全 staging 草稿必写场景文字后提交成功产生 awaiting_author 候选。
4. **作者通道**：弹出必填理由后 `ack` 签发 3 条凭据（INK-OUTLINE-002/003、STORY-CURRENT-CHAPTER-BEHIND，2027-01-06 到期）；随后 `commit` 成功，**revision 0 → 1**，候选清空并出现成功横幅；落盘确认 `chapters/chapter-02.md` 生效、镜像一致、delta 1 个、审计 gates 10 / decisions 2。
5. **结构**：12 阶段网格（覆盖 2/12）、阶段卡表与发现；文件树（10 个白名单入口）；`workspaceFiles.read` 预览 `大纲/chapter-02-outline.md` 的 front matter；“让 AI 修订”把含 `inkwell_submit_outline` 的 prompt 填入输入框（未发送）。
6. **账本·记忆**：账本 revision 1、镜像一致、delta、追踪摘要；按章加载伏笔（铜灯/钟楼等）；记忆列表；提案 `mem-20261230-c3d4` 在界面批准（必填理由）→ 提示已调用 `extractMemory`；pending 数从 1 → 0，记忆记录从 1 → 2，审计新增一条，头部告警消失。
7. **角色**：8 角色策略卡、当前会话 `inkwell-chief` 高亮、chief 7 项委派矩阵、预设显示名（来自宿主 agent-presets）。
8. **设置**：从总览“打开设置”经 `settingsNavigation.open({section:'inkwell'})` 打开，当前 section「墨井」；修改 `ackTtlHours` 168→169 保存成功（CAS）并落盘；外部修改 `config.json` 后再次保存显示 `CONFIG_CONFLICT` 告警且草稿未丢、磁盘未被覆盖；点“重新读取（放弃草稿）”恢复；全程无控制台错误。
9. **右侧助手**：从工作台“助手”切到当前会话并打开 panel（修复了 openTab 时序），显示真实摘要；“填入 /inkwell-write 3”成功写入**会话输入框草稿**（未发送），随后清除草稿。
10. **工具卡片**：mock 触发真实 `inkwell_doctor` 调用；宿主执行（role allowlist 通过）并持久化 `meta`；消息流中出现我们的 `[data-ik-toolcard="inkwell_doctor"]` 卡片，显示“体检健康/有效项目/配置方案/账本 revision 1/契约通过 7/总数 7”等真实摘要，以及 `MOCK_TOOL_DONE` 后续文本；没有出现宿主通用卡片。

## 7. 已知限制与注意

- 实时性：所有数据在进入页面/操作后/显式刷新时读取；没有订阅宿主事件流或文件 watcher。长耗时命令（如完整体检、门禁）由按钮的 loading 状态表示。
- 会话选择：工作台优先“非空白 + 最近更新”的会话；可通过顶部会话选择器切换工作台所用会话（这不会改变 App 的主视图会话）。空白占位会话在选项中标为「（空白会话）」。
- 结构页文件浏览器只列白名单目录；隐藏/符号链接不显示；预览通过 `workspaceFiles.read` 的 UTF-8 行窗口，最多先 400 行，可继续加载；不是逐字节查看器。
- 记忆检索是 `memory.search` 的简单子串过滤（与后端实现一致），不是语义向量检索。
- 界面主体为中文；locale 命名空间 `inkwell-ui` 只注册了外壳字典（zh/en）。若要完整 i18n，需要把组件文案接入 `ctx.locale`。
- `/inkwell --ui` 是 `/inkwell` 的内部模式；`/` 命令菜单只列既有的 14 条命令，不会单独出现桥接命令。它不暴露给模型工具表，也不接受客户端传入 root。
- 本机验收没有使用真实付费 LLM；工具卡与对话流来自本地 mock adapter。真实模型下的工具调用语义由宿主与既有工具测试覆盖；本轮未对真实 DeepSeek API 做端到端调用。
- 没有新增 Node 运行时依赖，也没有新增 HTTP/WS 路由；所有写入仍经过既有门禁、作者放行、revision CAS、审计与控制文件保护。

## 8. 变更文件索引

- 新增：`client/**`、`lib/ui/bridge.js`、`lib/ui/tool-meta.js`、`lib/memory/proposals.js`、`scripts/build-client.mjs`、`scripts/verify-client-bundle.mjs`、`test/cases/ui-backend.spec.mjs`、`test/cases/ui-client-logic.spec.mjs`、`test/cases/ui-client-bundle.spec.mjs`、`docs/UI.md`
- 修改：`package.json`（version 0.2.0、exports/dsh.client/devDependencies）、`index.js`（UI 桥接模式、工具 presentationMeta、ack/commit 结构化 data、gate 额外字段）、`lib/core/errors.js`（新错误码）、`lib/orchestrator/pipeline.js`（跳过已裁决提案）、`lib/core/define-tool.js`（保留 presentationMeta）、`docs/ARCHITECTURE.md`（入口/就绪度更新）
- 预构建产物：`lib/client.js`（由 `client/` 生成；不要手改；`lib/client.js` 被 npm 包包含）

验收证据目录（本机临时）：`<临时目录>`；测试/审计日志：`<临时目录>`。
