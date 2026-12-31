# 架构说明（ARCHITECTURE）

> 对应实现：`<仓库根>\`
> 最近核对：2026-12-30（v5 打磨后，角色/工具/命令数字与代码常量 parity 锁定）

---

## 1. 一句话

**墨井把「模型动笔」和「事实把关」彻底分开**：模型只写草稿、提交候选与登记 findings，
所有进入 `chapters/` 唯一生效稿与账本 revision 的动作都过**同一条确定性判定链与作者放行协议**——链子在代码里跑、规则可对着源码核。

- **story 项目是真相源**：`chapters/`（唯一生效稿）、`大纲/`、`设定/`、`characters/`、`characters`、`story.md`、`continuity/` 与账本（`墨井/ledger/`）只接受受控入口写入。
- **模型永不自批**：模型工具永不写入 `by: 'author'` 的放行凭据（ack）；ack 只存于 `墨井/audit/acks.json`，只能由作者本人通过终端 CLI `inkwell ack` 或宿主斜杠命令 `/inkwell-ack` 签发。

---

## 2. 目录结构（当前真实布局）

```
dsh-inkwell/
├── package.json              # bundle 清单（dsh.bundle.patch → cordis.patch.yml；files 含 references；dsh.client + exports["./client"]；零运行时 dependencies）
├── cordis.patch.yml          # 插件本体增量 insert 行 + 主编 preset（含 7 个 dsh-tool-subagent）+ 7 条角色 preset
├── index.js                  # 宿主接线 apply(ctx, config)：13 个模型工具、14 个斜杠命令（/inkwell --ui 内部模式）、sections、pre-execute + guard 钩子
├── client/                   # 浏览器客户端源码（React；index.jsx 入口 / logic 零依赖纯逻辑 / ui 页面与组件 / inkwell.css）
├── scripts/                  # 同步/校验脚本 + build-client.mjs（esbuild → lib/client.js）+ verify-client-bundle.mjs
├── LICENSES.md               # 许可聚合（MIT vendor 声明 + MITNC 未复用声明 + 文学归属声明）
├── roles/                    # 7 份角色 prompt（由 scripts/sync-role-policy.mjs 同步权限区块）
├── contracts/                # 7 份角色契约（派生字段由 role-policy.js 生成，validateContract 运行时校验）
├── references/               # hero-journey.md —— Vogler 12 阶段（运行期主表）+ Campbell 17 阶段对照 + 阶段卡模板 + 麦基分工
├── presets/presets.yml       # 由 role-policy.js 自动生成的可读/可解析副本（勿手改；parity 测试锁死）
├── lib/
│   ├── ui/                   # bridge.js（/inkwell --ui 数据与受控写桥）/ tool-meta.js（工具 presentationMeta 安全摘要）
│   ├── core/                 # role-policy.js（唯一角色/写集/工具事实源） / paths.js（路径拼接与兼容 re-export） /
│   │                         # config.js / doctor.js / ack-store.js / fs-atomic.js / fs-safe.js / errors.js / logger.js / tokens.js / yaml-lite.js 等
│   ├── story/                # hero-journey.js —— 阶段归一化 / parseHeroJourney / validateHeroJourney / scanHeroStages / previousHeroStage / heroArcCoverage
│   ├── story-cli/            # locate / probe / run / api —— 外部 story CLI 探测式封装：只读命令进程内直调 src/cli.js 的 runCli（1–10ms vs 子进程 ~330ms），写命令回落子进程；api.js 按项目内容指纹记忆化项目级结果
│   ├── gates/
│   │   ├── chain.js          # ★ 唯一判定链 evaluate()（本地确定性步骤 + 外部 CLI 步骤覆盖度追踪）
│   │   ├── gate-input.js     # buildGateInput() —— 五条入口统一的门禁入参组装（禁止散参拼装）
│   │   ├── outline-contract.js # 细纲定位 resolveOutlineFile + vendor check-outline-contract 适配（INK-OUTLINE-*）
│   │   ├── structure-gate.js # checkStructureGate（单章）+ inspectStructure（全书只读体检）→ INK-HERO-*
│   │   ├── inkwell-rules.js  # 字数 / 依赖闭合 DSL（INK-DEP-001..004） / 隐藏人物 / provenance / scope / 上下文预算
│   │   └── vendor/           # oh-story 7 个上游 MIT 脚本字节级原样拷贝（CommonJS，受 SHA256 保护）
│   ├── ledger/               # story-project / delta / oh-mirror / candidates（候选区 + promoteCandidate + 锁内快照） /
│   │                         # submit（submitChapter 落盘闸） / commit（账本事务） / outline-files
│   ├── memory/               # store / keyword / views / conflict / inject / proposals（记忆提案作者裁决 + 审计）
│   ├── context/              # dep-graph / packer
│   ├── orchestrator/         # pipeline.js（★ 共享三函数状态机） / chapter-loop.js（薄串行封装） / dispatcher.js / contracts.js
│   ├── plugin/               # review-protocol.js（审校回执 schema / Unknown→review / grounding 逐字核验）
│   ├── subagent/             # capabilities.js（运行时能力探测） / json-schema.js
│   └── schema/               # schema 模板说明（含 agent-contract.schema.yaml）
├── cli/inkwell.mjs           # 零依赖 CLI（doctor / gate / structure / config / memory / init / ack / promote / commit 等）
├── scripts/                  # 开发脚本（不进 npm 包）：sync-role-policy / check-test-parity / test-runner-selftest / verify-fail-to-pass / check-prompt-v5 / run-literary-eval
├── docs/                     # ARCHITECTURE / COMPAT / INSTALL / LICENSES / REVIEW-REPORT
└── test/                     # 零依赖测试台（run.mjs 防假绿、fullName + bodyHash 基线核对、test-migrations.json 迁移台账、cases/*.spec.mjs、fixtures/literary/）
```

**插件与 CLI 共用同一份 `lib/`**——宿主装不上时，CLI 仍是可用的降级与作者裁决通道。

---

## 3. 三层职责与双空间目录

| 层 | 位置 | 职责 | 是不是真相源 |
|---|---|---|---|
| 宿主接线层 | `index.js`、`cordis.patch.yml`、`presets/presets.yml` | 注册工具/命令/prompt section/守卫钩子；声明 preset 工具面与派生权限文案 | 否（由 `role-policy.js` 约束） |
| 宿主无关核心 | `lib/`、`cli/inkwell.mjs` | 判定链、候选区、账本事务、记忆、装配、共享 pipeline 状态机、契约校验 | 否（**唯一裁决逻辑**在这里） |
| 真相源 | story 项目目录（见下） | 剧情事实、唯一生效正文、账本与凭据 | **是** |

**双空间分离（中文业务空间 vs 点目录工作空间）**：

| 空间 | 路径 | 性质 | 谁能写 |
|---|---|---|---|
| **真相源与审计空间 `墨井/`** | `墨井/config.json`、`墨井/audit/acks.json`、`墨井/audit/{gates,decisions,memory}.log` | 项目配置、作者放行凭据（by=author）、只追加审计 JSONL | `墨井/config.json` 经受控配置写入；`acks.json` 仅经 `issueAuthorAck`/`saveAck`（作者通道）且原子写；审计由 logger 追加；模型工具不可直写 |
| **真相源与审计空间 `墨井/`（账本与记忆）** | `墨井/ledger/mirror/state.json`、`墨井/ledger/mirror/deltas/*.json`、`墨井/ledger/mirror/_tracking-state.json`、`墨井/memory/**` | 账本状态（revision 单调递增）、delta 记录、派生镜像（只由真相源单向生成）、记忆记录 | `commit` 账本事务（`commitApprovedRun` 内部调用）与受控记忆写入；**禁止 raw fs 直写** |
| **工作空间 `.inkwell/`** | `.inkwell/staging/`（草稿暂存） | 草稿缓冲 | writer、chief、architect（各自范围，见 §5 矩阵）可 raw fs 写；提交入口从这里读 |
| **工作空间 `.inkwell/`** | `.inkwell/work/<role>/`、`.inkwell/work/runs/<runId>/run.json` | 各角色专属工作区、任务包 `task.md` 与 run 状态文件 | 本角色 raw fs 可写；`run.json` 由 pipeline `saveRun` 原子写 |
| **工作空间 `.inkwell/`（受控区）** | `.inkwell/candidates/`、`.inkwell/submitted/`、`.inkwell/versions/` | 候选稿清单与字节、已提交归档、不可变旧稿快照 | 仅代码受控写入；**任何角色 raw fs 禁写**（`guardWriteIntent` 拦截控制/版本区） |

story 业务真相源目录（`chapters/`、`正文/`、`大纲/`、`设定/`、`characters/`、`plot/`、`continuity/`、`story.md`、`style-sheet.md`、`账本/`、`追踪/`）同样全部禁止 raw fs 直写。

---

## 4. 唯一判定链（`lib/gates/chain.js` `evaluate`）

```
  inkwell_gate_check（模型工具）
  tools/pre-execute 写前提示
  submitChapter（inkwell_submit_chapter / 内部提交）
  runPipelineGate（pipeline.js：recordCandidateAndReview）
  promoteCandidate / commit（晋升与提交事务复核）
        │  全部经 buildGateInput() 组装 ctx
        ▼
  lib/gates/chain.js evaluate(ctx)  ──► verdict: pass | review | block | unavailable
```

五个入口统一通过 `buildGateInput` 组装参数，**不允许散参拼装**（模型 `args` 中的 `stepOverrides` 不会透传进 `buildGateInput`）。

| 步骤 id | 内容 | 默认失败级别 | 说明 |
|---|---|---|---|
| `outline` | 细纲契约（vendor `check-outline-contract.js` + `INK-OUTLINE-*`） | `review_required`（`outlineContractStrict=true` 才 `blocking`） | 宽松档不阻断，进 findings 交裁决 |
| `structure` | 英雄之旅阶段卡（`checkStructureGate` → `INK-HERO-001..006`） | 见下表 | 先于文本层、纯本地零 token |
| `degeneration` | 硬退化（复读 / 截断 / 占位符 / 元信息泄漏 / 工程词） | `blocking` | vendor MIT 脚本 |
| `ai-patterns` | AI 腔高危句式 | `review_required` | vendor MIT 脚本；支持 `--respect-skip` |
| `prose` | 文风 lint（`story prose -`） | `review_required`；CLI 不可用记 `unavailable` | 触发 `INK-GATE-COVERAGE` |
| `voices` | 角色口吻雷同（`story voices - --path`） | `review_required`；CLI 不可用记 `unavailable` | 触发 `INK-GATE-COVERAGE` |
| `mentions` | 隐藏实体（本地 `checkHiddenEntities` + `story mentions`） | 本地命中 `blocking`；CLI 不可用记 `unavailable` | 本地规则离线仍执行 |
| `names` | 命名冲突（`story names`） | `blocking`（CLI 不可用记 `unavailable`） | 触发 `INK-GATE-COVERAGE` |
| `word-count` | 字数区间（`inkwell-rules.checkWordCount`，步骤 id 是 `word-count`，不是 vendor 文件名） | `blocking`（无 `target_words` 时 `skipped`） | 本地确定性规则 |
| `dependencies` | 依赖闭合 `checkDependencyClosure`（`INK-DEP-001` 必写缺失 blocking / `002` 顺序 blocking / `003` 禁写出现 blocking / `004` 软性缺失 advisory） | 001/002/003 `blocking`；004 `advisory` | 本地确定性规则 |
| `continuity`（`forCommit: true` 启用） | 连续性合同（`story continuity`） | `blocking`（提交事务复核时启用） | 避免落盘后才查的时序倒挂：候选/晋升/commit 均带 `forCommit: true` |
| `clues`（`forCommit: true` 启用） | 伏笔公平性（`story clues`） | `review_required`（提交事务复核时启用） | 同上 |

关键不变量：

- **离线 `INK-GATE-COVERAGE` 是显式 `review_required`，不是静默 pass**：当 `prose`/`voices`/`mentions`/`names` 等外部 story CLI 步骤因 CLI 不可用而未完整执行时，`coverageComplete=false`，链尾统一追加 `INK-GATE-COVERAGE`（`review_required`），须作者按 `candidateSha256` 签发 chapter ack 才能晋升。本地核心步骤抛错或读稿失败 → `INK-GATE-INTERNAL`（`blocking`，`localFailure: true`），verdict 为 `unavailable`，**fail-closed**。
- **`strict` 只控制本地阻断严格度，不取消作者裁决**：`strict: false` 把未放行 blocking 标 `lenient: true` 降为 advisory（记审计），但 `review_required`（含离线 `INK-GATE-COVERAGE` 与审校 `review`）仍须作者 ack 才晋升（见 `docs/COMPAT.md` 配置口径）。
- **ack 精确匹配且可过期**：凭据字段含 `ruleId`、`scope`（仅 `finding` 或 `chapter`，禁止 `scope=project` 永久放行）、`reason`、`by: 'author'`、`at`、`expiresAt`，候选稿放行绑定 `candidateSha256`。改稿导致 sha 变化、scope 不符或 `expiresAt` 过期 → ack 不生效。`chain.js` 步骤 id 中的字数步骤是 `word-count`。
- **结构规则分级表**（`lib/story/hero-journey.js` `validateHeroJourney`）：

| 规则 ID | 触发条件 | gate |
|---|---|---|
| `INK-HERO-001` | 未声明 `hero_journey.stage` 且 `heroJourneyRequired=true` | `blocking`（默认 `loose` 档不强制） |
| `INK-HERO-002` | 声明了非法阶段名（不在 1–12 规范 id/别名内） | `blocking`（`inspectStructure` 同时计入 `invalidDeclared`） |
| `INK-HERO-003` | 空壳阶段卡（缺 `function` 或 `turn`） | `advisory` |
| `INK-HERO-004` | 同 `track` 阶段序低于前文同轨最高阶段且未声明 `regression: true` | `review_required` |
| `INK-HERO-005` | 同轨相邻声明阶段跨度 > `heroMaxStageJump`（默认 4） | `advisory` |
| `INK-HERO-006` | 显式 `order`（`declaredOrder`）与阶段规范序号 `order` 不一致 | `review_required`（`hero.order` 恒为规范序号，不被 `order` 覆盖） |

### 4.1 两轴分工与文学归属（`INKV5-020` 纠正后）

| 轴 | 管什么 | 归属与版本事实 |
|---|---|---|
| **麦基** | 场景价值电荷与转折、冲突升级、危机两难、代价与人物弧光——「这一章为什么必须发生」 | 罗伯特·麦基著作是《故事》《对白》《人物》。**《故事写作大师班》（The Anatomy of Story）是约翰·特鲁比（John Truby）的著作，不是麦基的**。 |
| **英雄之旅** | 可定位、可机械校验的阶段坐标——「读者在第几章知道自己在哪」 | 运行期十二阶段表取 **Christopher Vogler《作家之旅》12 阶段**（幕分组 5-4-3：1–5 第一幕·启程 / 6–9 第二幕·启蒙 / 10–12 第三幕·回归），灵活地图可省略可调序、非僵硬公式；对照表给出 **Joseph Campbell《千面英雄》17 阶段**（5-6-6：启程 5 / 启蒙 6 / 归来 6）。**两套编号不可混用**，跨体系映射见 `references/hero-journey.md`（含 `track` 字段用法）。 |

其它归属事实：三幕源自古希腊戏剧传统（亚里士多德《诗学》论情节整一与开端/中段/结尾），后有弗赖塔格五幕金字塔（《戏剧技巧》），悉德·菲尔德《电影剧本写作基础》的贡献是把三幕范式系统化为银幕剧本结构（规范称「菲尔德银幕三幕范式」，不说三幕由菲尔德发明）。Blake Snyder《救猫咪》（BS2）明确为十五节拍；「九节拍」仅作通用术语使用，不附会未核实人名。

裁决原则：**因果优先于坐标**——不为凑阶段名写没有代价的转折；**机械层只判声明合法性与字段闭合**，「场景价值电荷是否真的翻转、两难是否成立、措辞是否有麦基意义上的危机高潮」属于文学判断，由审校角色与作者裁决，代码不冒充能做文学品味判定。

### 4.2 审校回执协议（`lib/plugin/review-protocol.js`）

- `parseReviewReceipt`：非 JSON、缺 `verdict`/`findings`、`verdict` 不在 `pass|review|block|Unknown` 内、或 `stopReason !== 'completed'`（如 `max-tokens`）→ `{ ok: false, errorCode: 'REVIEW_FAILED' }`；`pipeline.js` 将其转成 `INK-REVIEW-FAILED`（`blocking`，`reviewFailed: true`）并阻断晋升。
- `verdict: 'Unknown'` 或 `unknowns` 非空 → `effectiveVerdict = 'review'`（`mappedFromUnknown: true`），交作者裁决，不当作 pass；若无 decision-grade finding 则补 `INK-REVIEW-UNKNOWN`（`review_required`）。
- `groundReviewFindings`：非 `omission` 类 finding 的 `evidence` 必须**逐字**出现在被审草稿中，否则 `gate` 降为 `advisory` 且 `unverifiedEvidence: true`（留痕不删除）；`omission` 必须有 `location`/`position` 才保留最高 `review_required`。

---

## 5. 角色单一事实源与写集矩阵（铁律：一个事实源）

唯一事实源是 **`lib/core/role-policy.js`**（`ROLE_FS_WRITE_SCOPE`、`ROLE_WRITE_SCOPE`、`ROLE_READ_SCOPE`、`ROLE_TOOL_ALLOWLIST`、`TRUTH_SOURCE_DIRS`、`TRUTH_SOURCE_FILES`、`CONTROL_*`、`canRoleRawFsWrite` 等）。
`lib/core/paths.js` 只做路径拼接与 re-export；`cordis.patch.yml` 的 persona 权限块、`roles/*.prompt.md` 的权限块、`presets/presets.yml`、`contracts/*.contract.yaml` 全部由 `scripts/sync-role-policy.mjs --write` 派生，`--check` 与 `test/cases/role-policy-parity.spec.mjs` 锁死零漂移。

### 5.1 模型可见墨井工具：`13 个模型工具`

`index.js` `MODEL_TOOLS`（长度 13）恰为 8 个角色 `ROLE_TOOL_ALLOWLIST` 的并集：

1. `inkwell_doctor` — 体检（技能家族、story CLI、7 个 vendor 脚本含 `wordcount_core.js`、7 契约、账本/配置损坏状态）
2. `inkwell_context_pack` — 按依赖图与预算装配任务包
3. `inkwell_gate_check` — 对指定草稿跑统一判定链（`buildGateInput` + `evaluate`）
4. `inkwell_structure_report` — 全书结构只读体检（`inspectStructure`）
5. `inkwell_submit_chapter` — 提交正文走 `submitChapter` 落盘闸（详见 §6）
6. `inkwell_memory_search` — 按角色四视投影检索记忆（角色身份按会话解析，不信模型自报 `roleId` 越权）
7. `inkwell_memory_propose` — 提交记忆提案（带 `provenance` 来源，随账本事务/受控流程生效，非模型直写真相源）
8. `inkwell_decision_record` — 记录创作决策日志（模型工具只能写决策/审计记录，**不能**写 `by:'author'` 的 ack）
9. `inkwell_chapter_commit` — 触发已放行候选/运行的受控提交（`commitApprovedRun`，内部仍查作者 ack）
10. `inkwell_submit_outline` — 受控写 `大纲/**.md` 细纲（仅 `inkwell-architect` 与 `inkwell-chief`；覆盖前旧字节快照到 `.inkwell/versions/大纲/<文件名>/<seq>-<sha12>.md`）
11. `inkwell_submit_setting` — 受控写设定/角色卡（architect 限 `设定/`，characterizer 限 `characters/` 与 `设定/角色/`，chief 可写 `设定/` 与 `characters/`；覆盖前同样快照到 `.inkwell/versions/<dir>/<name>/`）
12. `inkwell_run_chapter` — 仅 chief：用宿主 `Dispatcher` 驱动受控串行编排 `runChapterLoop`（预检→任务包→写作委派→审校回执→候选；不越过作者 ack 直写 `chapters/`；受 `maxParallel`/单章预算/`maxRunMinutes`/`maxDelegationPromptBytes` 约束）
13. `inkwell_review_submit` — 仅 chief：提交 continuity/lint 审校回执，工具内做 `parseReviewReceipt` 校验与 `groundReviewFindings` 证据 grounding，未落地证据直接拒绝；通过后转 `recordCandidateAndReview` 进入候选区待作者裁决

各角色 `tools_allowed`（`ROLE_TOOL_ALLOWLIST`）：

| 角色 preset | 工具数 | 工具构成 |
|---|---|---|
| `inkwell-chief` | 13 | 基础 7 个 + 全部 4 个受控提交/事务工具（`submit_chapter`/`submit_outline`/`submit_setting`/`chapter_commit`）+ 受控编排与回执工具（`inkwell_run_chapter`/`inkwell_review_submit`） |
| `inkwell-architect` | 9 | 基础 7 个 + `inkwell_submit_outline`、`inkwell_submit_setting` |
| `inkwell-characterizer` | 8 | 基础 7 个 + `inkwell_submit_setting` |
| `inkwell-writer` | 8 | 基础 7 个 + `inkwell_submit_chapter` |
| `inkwell-keeper` | 8 | 基础 7 个 + `inkwell_chapter_commit` |
| `inkwell-scout` / `inkwell-continuity` / `inkwell-lint` | 7 | 仅基础 7 个（`doctor`、`context_pack`、`gate_check`、`structure_report`、`memory_search`、`memory_propose`、`decision_record`） |

基础 7 个工具全角色一致；**没有任何角色拥有写 `acks.json` 或签发 `by:'author'` ack 的模型工具**。

### 5.2 斜杠命令：`14 个斜杠命令`

`index.js` `COMMANDS`（14 项，每项有独立 `handler` 函数，不再是全部跑 `runDoctor` 的假闭环）：

| 斜杠命令 | 真实业务动作 | 是否写真相源/账本 |
|---|---|---|
| `/inkwell` | 墨井总入口简报：当前作品、账本修订号、待裁决候选稿 | 只读 |
| `/inkwell-doctor` | 调 `lib/core/doctor.js` 输出体检报告 | 只读 |
| `/inkwell-structure` | 全书阶段覆盖度、逐章阶段卡与 `invalidDeclared` 体检 | 只读 |
| `/inkwell-init` | 初始化 story 项目与 `墨井/`、`.inkwell/` 目录与默认 `standard` 结构档 | 初始化项目骨架（作者显式命令） |
| `/inkwell-write` | 调 `prepareChapterRun` 做写前闸与任务包装配，输出给写手的任务包/草稿路径 | 写 `.inkwell/work/runs/`（不写 `chapters/`） |
| `/inkwell-review` | 调 `recordCandidateAndReview` 将草稿与审校回执写入候选区 | 写 `.inkwell/candidates/`（不写 `chapters/`） |
| `/inkwell-ledger` | 读取账本 revision、delta 摘要与派生镜像一致性 | 只读 |
| `/inkwell-clues` | 本章依赖伏笔与待回收线索看板 | 只读 |
| `/inkwell-memory` | 按当前会话角色投影只读检索记忆 | 只读 |
| `/inkwell-resume` | 跨会话恢复最近 run、待裁决候选与下一步指令 | 只读（恢复提交由 `/inkwell-commit` 触发） |
| `/inkwell-ack` | 作者本人签发放行凭据（`by:'author'`，要求 `--reason`，绑定 sha/scope/`expiresAt`） | 写 `墨井/audit/acks.json`（**仅作者通道**） |
| `/inkwell-commit` | 调 `commitApprovedRun` 晋升已放行候选并执行 `commit` 账本事务 | 是（先验 ack 与 revision CAS） |
| `/inkwell-cancel` | 按章号 / `--run <runId>` / `--all` 释放派单租约并尝试中断对应子代理（`subagents.interruptByUser`），写审计与释放原因 | 写委派运行留痕与审计 |
| `/inkwell-runs` | 列出活跃派单租约、运行预算与最近委派留痕（契约注入字节、回执校验结果、outcome） | 只读 |

### 5.3 角色读写矩阵（与 `role-policy.js` 一致）

| preset | 宿主工具组 | raw fs 可写（`fs_writes_allowed`） | 逻辑写集（`writes_allowed`，真相源部分须走受控工具） | 受控写入口 | 委派能力 |
|---|---|---|---|---|---|
| `inkwell-chief` | subagent ×7 + skill + fs + fs-search + todo | `.inkwell/work/`、`.inkwell/staging/` | `墨井/audit/`、`.inkwell/work/`、`.inkwell/staging/` | 全部 13 工具（含 `submit_outline`/`submit_setting`/`submit_chapter`/`chapter_commit`/`run_chapter`/`review_submit`） | 仅 chief 有 7 个 `dsh-tool-subagent`，`maxDepth: 1` |
| `inkwell-architect` | skill + fs + fs-search | `.inkwell/staging/`、`.inkwell/work/architect/` | `大纲/`、`设定/`、`.inkwell/staging/`、`.inkwell/work/architect/` | `inkwell_submit_outline`（写 `大纲/`）、`inkwell_submit_setting`（写 `设定/`） | 无 |
| `inkwell-characterizer` | skill + fs + fs-search | `.inkwell/staging/`、`.inkwell/work/characterizer/` | `characters/`、`设定/角色/`、`.inkwell/staging/`、`.inkwell/work/characterizer/` | `inkwell_submit_setting`（写 `characters/`、`设定/角色/`） | 无 |
| `inkwell-scout` | skill + fs + fs-search（web 默认关） | `参考资料/`、`.inkwell/work/scout/` | 同 raw fs | 无（只写参考资料工作目录） | 无 |
| `inkwell-writer` | skill + fs + fs-search | `.inkwell/staging/`、`.inkwell/work/writer/` | 同 raw fs | `inkwell_submit_chapter`（草稿→候选区或晋升） | 无 |
| `inkwell-continuity` | skill + fs + fs-search | `.inkwell/work/continuity/` | 同 raw fs（`chapters/` 等真相源**只读**） | 无（输出审校 findings/记忆提案） | 无 |
| `inkwell-lint` | skill + fs + fs-search | `.inkwell/work/lint/` | 同 raw fs（`chapters/` 等真相源**只读**） | 无（输出审校 findings/记忆提案） | 无 |
| `inkwell-keeper` | skill + fs + fs-search | `.inkwell/work/keeper/` | `.inkwell/work/keeper/`、`账本/`、`追踪/`、`墨井/audit/`、`墨井/memory/`、`墨井/ledger/` | `inkwell_chapter_commit`（账本事务，前置作者 ack） | 无 |

7 个专职角色 preset 均不挂载 `shell`/`bash`/`pwsh` 工具插件；即便 shell 被外部配置开启，`guardWriteIntent` 的 `guardShellCommand` 仍拦截 shell 直写真相源/控制文件（残余风险见 `docs/COMPAT.md`）。

角色 preset 的 `plugins` 只是**增量挂载**，不是白名单本身。每个 preset 末尾另挂 `@deepseek-ai/dsh-tool-registry-native`（`id: role-tool-registry`），其 `config.allow` 由 `allowedToolNamesForRole(role)` 生成，等于“墨井模型工具白名单 ∪ 宿主 fs/skill 白名单（`apply_patch`/`edit`/`glob`/`grep`/`read`/`read_image`/`skill`/`write`），chief 再加 7 个 `inkwell_<role>` 委派工具与 `todo_write`”。真实宿主给模型声明的工具集与 `tools.getAll(agent)` 即该集合；`pwsh`/`subagent`/`subagent_fork`/`web_fetch` 等宿主全局工具不会进入角色会话，子代理也继承同一裁剪。`tools.visible(scope)` 只是 scoped 注册层视图，不应用根插件的 `allow`，不能用来判断模型可见集。

`ROLE_READ_SCOPE` 是 raw fs 读取上限：`墨井/memory` **不在任何角色的 raw 读范围内**（包括 chief 的 `*`；`canRoleReadPath` 与 pre-execute 读守卫都会拒绝），四视记忆只能经 `inkwell_memory_search` 投影读取；`read`/`glob`/`grep` 无显式路径或目标为项目根时会枚举到隐藏记忆，也按 fail-closed 拒绝。未绑定墨井 preset 的代理在 story 项目内 raw 读取按未知角色拒绝；作者终端与受控 `inkwell_*` 工具不受影响。

---

## 6. 真实生产主链（`pipeline.js` 三函数状态机，非虚述）

宿主主编 preset（`inkwell-chief`）通过 7 个 `@deepseek-ai/dsh-tool-subagent` 委派工具（`toolName: inkwell_<role>`，`agentPreset: inkwell-<role>`，`allowedAgentPresets: [inkwell-<role>]`，`maxDepth: 1`，`provider: spawn`）派发专职角色；宿主模型路由默认继承用户配置（patch 与 `presets.yml` 不写死 `agentOptions`/`deepseek-flash`/`reasoningEffort`）。

**生产共享状态机在 `lib/orchestrator/pipeline.js`**，状态与落盘动作全部由代码决定：

```
prepareChapterRun（写前准备：定位细纲 → 依赖图 → 任务包装配 → 写前闸 → 预算闸）
  │  成功：state='drafting'（或 prepared），写 .inkwell/work/runs/<runId>/task.md；不碰 chapters/
  │  失败：state='blocked'（写前阻断）或 'budget_exceeded'（超预算）
  ▼
（模型写作 S5：主编经 inkwell_writer 委派写手产出草稿到 .inkwell/staging/，或直接交稿）
  ▼
recordCandidateAndReview（草稿读入 staging → 算 candidateSha256 → 本地统一门禁 forCommit:true
  │                      + 外部审校回执 parseReviewReceipt/groundReviewFindings + ack 过滤）
  │  无任何未 ack 的 blocking/review_required 且本地 gate 可晋升 → state='ready_to_commit'（写候选区，仍未碰 chapters/）
  │  有未裁决 review/blocking（含审校 Unknown、review_failed、INK-GATE-COVERAGE）→ state='awaiting_author'（候选留在 .inkwell/candidates/）
  │  门禁异常/本地失败 → state='unavailable'（fail-closed，不碰 chapters/）
  │  与已存在生效稿字节完全相同（INK-DUP-001）或 append 模式撞已有版本 → status='rejected'
  ▼
作者本人裁决（唯一放行来源：CLI `inkwell ack` 或宿主斜杠 `/inkwell-ack` → `by:'author'` 写入墨井/audit/acks.json）
  │  模型 onDecision 回调 / decision_record 均无权代替 ack
  ▼
commitApprovedRun（promoteCandidate 锁内复核候选 sha + 重跑 forCommit 门禁与 ack
  │               → 旧生效稿原字节独占写入 .inkwell/versions/chapter-XX/<seq>-<sha12>.md（永不覆盖）
  │               → 原子替换 chapters/chapter-XX.md 唯一生效稿 → 归档 staging
  │               → buildDelta（schema 校验 + 非空 result）+ expected_state_revision CAS → commit 账本事务
  │               → 派生后处理（镜像 diff / 记忆落账等）并审计记录 postOpsOk）
  ▼
state='committed'，账本 revision +1，唯一生效稿更新；晋升前预检 state/expectedRevision/acks/delta，
晋升后若提交异常/门禁复核失败/返回 !ok，则按晋升前快照补偿回滚（旧正文、promoted 注册表、
候选清单、staging、归档），回滚不完整会以 rollback.errors + status='failed' 明示，不伪装成功；
历史不可变版本快照按设计不删除
```

**调用方与入口映射（代码实际调用关系）**：

| 入口 | 直接调用的核心函数 | 说明 |
|---|---|---|
| 模型工具 `inkwell_submit_chapter` | `lib/ledger/submit.js` `submitChapter` | `buildGateInput(forCommit:true)` + `evaluate`：`pass`/`review` 均只 `saveCandidate` 进 `.inkwell/candidates/` 返回 `awaiting_author`（带 `candidateId` 与 `verdict`），绝不直接写 `chapters/`；`block` → `rejected` 保留 staging 草稿；`unavailable`/`localFailure` → `unavailable`。正文与账本唯一写入事务是 `commitApprovedRun`→`commit` |
| 模型工具 `inkwell_chapter_commit` | `commitApprovedRun` | 内部核 `candidateSha256`/run、重跑 `promoteCandidate`（复核 forCommit 门禁与 ack）+ `commit` 账本事务 |
| 斜杠 `/inkwell-write` | `prepareChapterRun` | 写前闸与任务包装配（`index.js`） |
| 斜杠 `/inkwell-review` | `recordCandidateAndReview` | 草稿落候选 + 本地门禁 + 审校 grounding（`index.js`） |
| 斜杠 `/inkwell-commit` | `commitApprovedRun` | 作者凭据核验后晋升与提交 |
| `lib/orchestrator/chapter-loop.js` `runChapterLoop` | 依次调上述 `pipeline.js` 三函数 | **薄串行封装**（S0–S10 trace 标签映射到三函数的真实阶段），供一次性串行编排调用与测试驱动；它**不是**宿主命令唯一的生产入口，也不再自带一套独立门禁/delta 逻辑 |

**S0–S10 标签与真实函数对应（不再虚述 S0–S10 各自为政）**：

| 标签 | 标题 | 当前真实落点 |
|---|---|---|
| S0 | 预检 | `prepareChapterRun`（story 项目校验、`resolveOutlineFile` 精确匹配本章细纲、配置 fail-closed） |
| S1 | 承接检查 | `prepareChapterRun` 内部依赖图/前文与上下文收集（机械承接锚点，文学承接由主编判断） |
| S2 | 依赖图 | `buildDepGraph`（在 `prepareChapterRun` 内调用） |
| S3 | 上下文装配 | `packTaskPackage`（写 `task.md`，预算超限进 `budget_exceeded`） |
| S4 | 写前闸 | `prepareChapterRun` 内 `checkStructureGate` / 细纲契约（按 `outlineContractStrict`）/ 隐藏人物预检 |
| S5 | 写作 | 宿主模型/子代理执行：chief 用 `inkwell_writer` 委派，或直接交外部草稿；`chapter-loop.js` 负责发起委派并定位草稿 |
| S6 | 落盘闸（草稿闸） | `recordCandidateAndReview`（本地 `forCommit` 门禁 + 候选区写入；不直接改 `chapters/`） |
| S7 | 评审闸 | `recordCandidateAndReview` 内 `parseReviewReceipt` + `groundReviewFindings`（由主编收集 continuity/lint 回执传入 `reviews`，或 `requireReviews` 强制收齐） |
| S8 | 作者裁决 | 无未放行项 → 跳过待裁决直进提交；有未放行项 → `awaiting_author`，只能等作者 CLI/slash ack 后恢复（`commitApprovedRun` 复核 ack） |
| S9 | 定稿提交 | `commitApprovedRun`（`promoteCandidate` 快照 + 原子晋升 + `buildDelta`/`validateDelta` + `commit` 事务 CAS） |
| S10 | 推进 | 提交成功后的 revision 与 `postOps` 后处理结果汇报（`commitApprovedRun` 返回），节奏与下一章选择交作者 |

**子代理回执跨版本兼容（`dispatcher.js`）**：不按包版本硬猜，运行期读 `provider capabilities.outputSchema === true`（`lib/subagent/capabilities.js`）才传原生 `outputSchema`；`0.3.0-rc.4`/`0.3.0-rc.5` 原生支持 `outputSchema`/`structured`，`0.4.0-rc.1`/`0.4.0-rc.2` 已移除。无原生 schema 时在任务包尾部附回执 JSON 格式说明，`parseSubagentResult` 优先读非空 `result.structured`（旧宿主），否则从 `output` 文本块提取 JSON 并用本地 schema 校验，且校验 `stopReason === 'completed'`。委派子代理名不固定复用（省略固定 `name` 或加唯一后缀），避免第二次派单触发宿主 `DUPLICATE_AGENT_NAME`。

---

## 7. 配置口径（`strict` 与 `profile` 两轴独立）

- **阻断严格度 `strict`（布尔，默认 `true`）**：控制本地 `blocking` 是否直接拒绝落盘。`strict:false` 时本地 blocking 降为带 `lenient:true` 的 advisory；但 `review_required`（如离线 `INK-GATE-COVERAGE`、审校 `review`/`Unknown`）仍须作者 ack 才能提交。
- **结构档 `profile`（派生自两个独立开关，不单独存字符串）**：
  - `loose`（宽松）：`outlineContractStrict=false, heroJourneyRequired=false` —— 默认，既有书稿零迁移；
  - `standard`（标准）：`outlineContractStrict=false, heroJourneyRequired=true` —— `inkwell init` 给新书默认写入；
  - `enforced`（严苛）：`outlineContractStrict=true, heroJourneyRequired=true` —— 细纲契约与阶段卡都阻断；
  - `partial`（自定义派生态）：`outlineContractStrict=true, heroJourneyRequired=false` —— 显示名固定为 **`自定义（细纲阻断·阶段提醒）`**（`PROFILE_LABELS.partial`），doctor/CLI 不显示裸 `partial`。
- 显式传 `false` 能覆盖配置中的 `true`（`buildGateInput` 与 `loadConfig` 均用 `!== undefined` 语义，不用 `||` 吞掉 `false`）。配置 JSON 损坏时 `loadConfig` 记 `_fileError`：门禁与写守卫 fail-closed（`INK-GATE-INTERNAL` / 非 read 工具拒绝），`doctor` 不抛异常而显著输出 `【配置损坏警告】`，`inkwell config --profile` 拒绝在配置损坏时覆盖原文件。

---

## 8. 旁路封堵与双层守卫（`index.js`）

- **第一层 `tools/pre-execute` 瀑布钩子**：执行 `guardWriteIntent`（真相源目录/文件、`墨井/audit/acks.json` 与 `.inkwell/versions`、`.inkwell/candidates` 等控制/版本区拒绝 raw fs 写，返回指向 `inkwell_submit_chapter`/`inkwell_submit_outline`/`inkwell_submit_setting` 或作者放行命令的原因）与 `guardRoleScope`（按会话 `agentPresets.presetForSession` 解析真实 `roleId`，校验 `ROLE_FS_WRITE_SCOPE`）。身份缺失（有 `exec.agent` 但解析不出角色）默认最小权限拒绝写项目路径；配置损坏时非 `read` 工具一律拒绝。
- **第二层 `ctx.tools.guard` 单调终局护栏**：跑同一套检查，与 pre-execute 结果取严。
- **fail-closed**：两个钩子的回调异常 `catch` 后均按**拒绝（deny）**处理（不再 `catch` 后 `next()` 放行）。
- **工具 execute 内角色鉴权**：`assertModelToolAccess` 在 `inkwell_submit_*`/`inkwell_chapter_commit` 等模型工具 `execute` 内再次核对会话角色与 `ROLE_TOOL_ALLOWLIST`（`roleId` 参数只对非模型调用生效），并校验 `projectRoot` 不越出已绑定项目根。

---

## 9. 记忆层

| 层 | 位置 | 内容 |
|---|---|---|
| L0 用户层 | `墨井/memory/ap/{global,genre,workflow}/` | 跨书偏好、文风指纹、工艺教训 |
| L1 书层 | `墨井/memory/book/<书>/` | 索引投影与四视文件 |
| L2 会话层 | `墨井/memory/session/<会话>/working-set.json` | 工作集指针 |
| L3 工艺层 | `墨井/memory/lessons/` | 全局工艺沉淀 |

- **形态**：Markdown + YAML front matter（`lib/core/yaml-lite.js` 自带零依赖编解码器），人可直接阅读、git 可 diff。
- **中文关键词命中**：任一 / 全部 / 排除三种模式，纯子串判断，不分词、不建索引；排除词优先于命中词。
- **四视隔离**：`world_fact` / `character_belief` / `narrative_progress` / `hypothetical` 受角色可见性矩阵约束；写手只见世界事实 + 角色信念，**假想续写对写手不可见**；偏好与工艺类 L0 记录全角色可见。
- **注入**：`inkwell:constitution` section 文本**恒定**（保 provider KV cache），动态信息走 `inkwell:pointer` 尾部短注；首轮常驻块 ≤1.5 KB，每轮触发块 ≤2 KB / top-4；被预算裁剪时在任务包尾部写「【本次省略】…」并记审计。
- 模型通过 `inkwell_memory_propose` 提交提案（须 `provenance` 来源），不直接覆盖真相源记忆；记忆正式写入随账本事务/受控流程完成。

---

## 10. 上下文装配（预算化）

`lib/context/packer.js` 按依赖图装配，裁剪优先级固定：前文摘录（≤1500 字）→ 伏笔节选（≤15 条）→ 记忆命中块。

- 硬约束块（契约 + 细纲）不可裁剪；裁剪项显式列在任务包尾部（省略可见）。
- token 估算 CJK 感知（中文约 1.5 字/token，其余约 4 字符/token），避免按英文 4 字符/token 把中文上下文撑爆预算。
- 总预算默认 12 000 tokens（`taskPackBudgetTokens` 可配）。

---

## 11. 事务、并发与恢复

| 维度 | 真实语义与代码位置 |
|---|---|
| 唯一生效稿 | `chapters/chapter-XX.md`（`proseDir` 默认 `chapters`，文件名两位补齐）；不会生成 `chapter-XX.r2.md` 多份并存正文，旧版本进不可变快照目录 |
| 不可变快照 | 正文旧稿：`.inkwell/versions/chapter-XX/<seq>-<sha12>.md`（`candidates.js` 锁内独占创建，同名冲突自增 seq）；细纲/设定旧稿：`.inkwell/versions/<原目录>/<去扩展名原名>/<seq>-<sha12>.md`（`snapshotBeforeOverwrite`）。均永不覆盖 |
| 并发与锁 | 文件锁（`lib/core/fs-atomic.js` `withFileLock`）保护 ack、config、候选晋升与账本提交临界区；`maxDepth:1` 禁止角色再委派；子代理委派名唯一化避免 `DUPLICATE_AGENT_NAME` |
| 乐观并发（CAS） | `chapter-delta.expected_state_revision` 必须等于当前账本 `state.json` 的 `revision`（`delta.js` `assertRevision` 在锁内核对），不一致拒绝并要求重读 |
| 幂等与防重复 | 相同 `candidateSha256`/正文字节重复提交判 `INK-DUP-001`（blocking）拒绝；非 `revision` 模式撞已存在章节直接拒绝「旧版本永不覆盖」 |
| 账本后处理可观测 | `commit` 后处理结果（`postOpsOk`、`failedSteps`）写入 `gates.log`；`doctor` 读取最近一次 commit 审计并提示 `pendingRebuild` |
| 会话恢复 | run 状态持久化在 `.inkwell/work/runs/<runId>/run.json`；`/inkwell-resume` 读取最近 run 与待裁决候选；`chapter-loop` 传入 `runId` 可从 S8 恢复提交 |

---

## 12. 派生镜像：单向

```
story 项目（真相源）  ──────►  墨井/ledger/mirror/_tracking-state.json（派生，只读消费）
```

`lib/ledger/oh-mirror.js` **只提供** `buildOhTrackingState` / `writeOhMirror` / `diffMirror`，没有任何反向写入函数（`test/cases/mirror.spec.mjs` 用导出名正则守住）。`writeOhMirror` 写入前还有运行时守门 `assertMirrorWriteTarget(root, file)`：目标不在 `墨井/ledger/mirror/` 下即抛 `PATH_DENIED`。每次提交后跑 `diffMirror()` 核对镜像一致性（doctor 同时报告 `mirrorConsistent`）。

---

## 13. M2 / M3 就绪度审计（只审计现状与缺口，本轮不扩 M2/M3 实现）

范围定义（沿用 v4 任务书）：M0（骨架 + 最小记忆层）与 M1（subagent 编排 + 单章循环）为既有基础；**M2 = 记忆完整化 + 全量门禁**；**M3 = 右侧栏创作台 / 评测 / 发布**。本轮只加固 M0/M1 地基与共用协议，M2/M3 功能不扩实现。

### 13.1 M2 就绪度（记忆完整化 + 全量门禁）

| 子项 | 已有地基（代码可指认） | 距 M2 完成的缺口 | 就绪度结论 |
|---|---|---|---|
| 记忆写入闭环 | `inkwell_memory_propose` 落提案并校验 `provenance`；`pipeline.js` `collectMemoryProposals` 只收来源合法且过 schema 的记录随事务生效；`memory/views.js` 四视隔离与 `inject.js` 注入已存在 | 跨会话自动记忆抽取的触发点覆盖（非仅随 commit 收集提案）、冲突消解（`memory/conflict.js`）在自动流中的强制裁决入口、记忆遗忘/TTL 与撤销事务尚未端到端产品化 | **部分就绪**（协议与隔离就绪，自动全生命周期未闭合） |
| 记忆跨角色安全 | 模型工具角色身份由 `assertModelToolAccess`/`resolveEffectiveRoleId` 按会话解析，拒绝模型自报他人 `roleId` 越权检索；`inkwell-memory` 斜杠命令按会话角色投影 | 外部记忆导入/导出格式与跨书 L0 共享审批流未定型 | 基础安全就绪 |
| 全量门禁本地段 | 12 步 `GATE_STEPS` + `buildGateInput` 统一入参 + `word-count`/`dependencies`/`structure`/`outline`/`degeneration`/`ai-patterns` 本地离线可跑；`forCommit` 提前纳入晋升复核 | 外部 story CLI 不可用时 6 个外部步骤只能降级 `unavailable` + `INK-GATE-COVERAGE`，本机若无完整 `story` CLI，全量外部覆盖无法离线替代 | **本地就绪 / 外部依赖环境**（须 `INK-GATE-COVERAGE` ack 或装 story CLI） |
| 门禁一致性 | 工具、CLI `gate`、pipeline、`submitChapter`、`promoteCandidate`/`commit` 均汇到 `buildGateInput` + `evaluate`；文学评测脚本锁定机械 TP/FN/FP/TN | 文学品味级门禁（麦基危机两难、真实价值电荷变化）非机械可判，须靠审校协议 + LLM 评测，不在纯机械门禁内强行伪实现 | 机械层就绪 |

### 13.2 M3 就绪度（右侧栏创作台 / 评测 / 发布）

| 子项 | 已有地基 | 缺口 | 就绪度结论 |
|---|---|---|---|
| 浏览器工作台 UI | **v0.2.1 已实现**：左侧「墨井工作台」7 页、右侧创作助手、设置「墨井」section、会话标题栏按钮、13 个工具结果卡片（19 个注册槽位）；`/inkwell --ui` 命令内模式经既有门禁/作者通道/CAS/审计读写；记忆提案作者裁决与工具 `presentationMeta` 摘要。构建、测试与真实 Electron/Web 验收见 `docs/COMPAT.md` 第九部分与 `docs/UI.md`（后者为 0.2.0 历史快照） | 实时推送/文件 watcher、完整 i18n、真实付费 LLM 下的端到端工具调用见 H-lane（需 `DEEPSEEK_API_KEY`） | **已实现并经隔离 Electron 真实宿主 + Playwright 验证（M-lane）；H-lane 待密钥** |
| 跨会话恢复 UI | run.json 持久化、`listRuns`/`loadRun`、`/inkwell-resume` 简报已实现；`ctx.agents.resume` 的跨会话真实宿主恢复效果未实测（标 `UNVERIFIED`） | `ctx.agents.resume` 真宿主实测、断线子代理句柄恢复、并发恢复冲突 UI 提示 | 后端数据就绪，宿主 resume 未验证 |
| 评测体系 | `scripts/run-literary-eval.mjs` + `test/fixtures/literary/` 合成玩具语料（按族切 dev/held-out，P1–P5/N1–N6/W1 机械与协议混淆矩阵）；`inkwell:constitution` 静态缓存友好结构 | 真实 LLM 的麦基场景/两难质量、去 AI 味提升率、独立 judge 一致率须合规 API 额度与外部裁判，本轮离线只能标 `UNVERIFIED`；规模仍为小样本合成集 | 离线机械与协议评测已落地；真实 LLM 文学评测 `UNVERIFIED` |
| 发布（npm/bundle） | `package.json` `"private": true`、零运行时 `dependencies`、`files` 含 `references/`；`cordis.patch.yml` 只 insert 增量行；`npm pack` 解包核对纳入总门禁 | `"private": true` 使 npm 公开仓库不可发布（需发布时显式决策改私有策略）；GitHub 仓库 CI、签名发布与多版本真宿主回归矩阵未建立 | 本地 bundle/tgz 安装包就绪；公开 registry 发布未开放（有意保留 `private:true`） |

---

## 14. 竞品复核与借鉴边界

| 竞品 | 借鉴点 | 边界 |
|---|---|---|
| `huangziyuan-general/dsh-novel-forge`（小说锻炉，MIT） | 模型只动笔、门禁审计在工具层、同章改值冲突拒绝、旧版永不覆盖（快照保留） | 自研实现 |
| `yushui2022/dsh-novel`（Novel Studio） | findings 逐字 evidence 锚定（`groundReviewFindings`）、中文关键词任一/全部/排除、省略可见 | 自研实现 |
| `lifangjin/dsh-maoying`（毛颖） | 工具面收窄、上下文按需预算装配、零依赖 CLI 兜底 | 自研实现 |
| `Phant0Meow/dsh-meow-memory`（**MITNC-1.0**） | 仅参考「静态 section 恒定保 KV cache、动态指针分离」的公开设计思想 | **未复制任何代码**，且本项目零运行时 `dependencies`、绝不引入该包 |
| `cindyguyuehu123/oh-story-dsh` | vendor 7 个 MIT 脚本字节级原样拷贝（`lib/gates/vendor/`，SHA256 受保护） | 未照搬其编排路线 |

完整许可清单见仓库根 `LICENSES.md`（`docs/LICENSES.md` 已合并为该文件的指针，避免两份内容漂移）；字节级复制的第三方脚本另有 `lib/gates/vendor/NOTICE.md` 逐文件声明来源、路径与许可。
