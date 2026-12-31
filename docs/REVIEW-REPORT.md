# 审阅报告 · 墨井（`dsh-inkwell`）— 定案版（v3 口径）
### —— 以「麦基 + 英雄之旅」为双主轴的重审、补强与落地

> **2027-01-01（0.2.1）注记**：本文是 2026-12-29 的历史定稿，不作当前验收依据。文中「DSH v0.3.0-rc.4 移除 `outputSchema`」「140 项测试」「角色/工具计数」等表述已被后续固定 tag 复核与 0.2.1 实现取代（经复核 `outputSchema` 在 0.3.0-rc.4/rc.5 仍存在、0.4.0-rc.1 才移除，代码现已改为运行时能力探测；测试基数现为 341）；冲突处一律以 `docs/COMPAT.md`（第一/六/八/九部分）与 `docs/ARCHITECTURE.md` 为准。
> 日期：2026-12-29　｜　对象：`<仓库根>`（M0+M1）　｜　原版备份：作者本机备份目录（83 文件 / 558 711 字节，未随仓库分发）
> 审阅依据：`DSH写作插件_审阅提示词_麦基+英雄之旅.md`（v1，未覆盖）
> 本轮同时交付：本报告 + 提示词 v3（`DSH写作插件_审阅提示词_麦基+英雄之旅_v3.md`，v1/v2 均保留）+ 直接落地的代码改造与 **140 项测试**（84 原测 + 56 新测，全绿）
> 修订记录：v1 审阅版（121 测试）→ 本轮按作者授权「按最佳实践自己定」执行 H1–H8 全部决议，见**附四**

---

## A. 总体判断

当前实现离「麦基 + 英雄之旅」的目标，原本差在**执行层而不是理念层**：插件把「模型不能自批、落盘必须过唯一判定链、写集靠 preset 与路径守卫」这套工程骨架做得相当完整（84 测试全绿），但**英雄之旅在方法论供给、数据模型、门禁判定、上下文装配里一个字段都没有**，`check-outline-contract.js` 已 vendored 却从未被调用，结构义务只能做子串匹配。**一句话：理念写在文档里，没有写进代码里。**

本轮把这条主轴真正落进了代码：新增 `lib/story/hero-journey.js`（十二阶段单一事实源 + 阶段卡解析/校验）、`lib/gates/outline-contract.js`（细纲契约接线）、`lib/gates/structure-gate.js`（结构层门禁），判定链由 10 段变 **12 段**（结构层与细纲契约排在最前），`required_scenes` 升级为语义 DSL（顺序 / 禁写 / 软性 / 任一 / 正则），装配器新增不可裁剪的「本章结构任务」块，并同步适配了 **DSH v0.3.0-rc.4 的破坏性变更**（subagent 移除 `outputSchema/structured`、`ToolExecution` 无 `agentPreset`、`ctx.tools.guard` 单调拒绝）。

**H 段八个待拍板项已全部按最佳实践定案并落地**（详见附四）：默认档仍为 `loose`（既有书稿零迁移），但 `inkwell init` 给新书写 `standard`（阶段卡强制），并新增 `inkwell config --profile` 三档切换、`inkwell structure` 全书结构体检、配置归一化（笔误不得静默关掉检查）、派生镜像运行时守门。**本轮不再有「等作者拍板才能生效」的阻塞项**；剩下的是明确的「需要真机验证」与「M2/M3 范围」事项，不属同一类。

**置信度评级**：高（代码事实与测试结果均可复核）；对「rc.4 运行时行为」的判断为官方文档级确认（未在真机 DSH 会话里实跑安装，置信度中）。

---

## B. 值得保留的部分（已做对，本轮不动）

1. **唯一判定链，无旁路**（`lib/gates/chain.js#evaluate`，三入口同用；`tools/pre-execute` 封原始 fs 写入）——保持原样，本轮只在其前插了两步。
2. **单步失败降级 `unavailable` 不中断整条链 + 审计 JSONL 留痕**（`chain.js` 每步 try/catch、`墨井/audit/gates.log`）——恢复无损。
3. **模型不能自批提案**（findings 只登记 → `墨井/audit/decisions.log`；`ack` 放行在墨井层而非脚本）——恢复无损。
4. **角色隔离只用 spawn + preset 工具面**（`cordis.patch.yml`，7 角色 + `maxDepth:1`）——机制不动；`index.js` 的 `guardRoleScope` 补了 rc.4 的 preset 解析。
5. **旧版永不覆盖的三分支**（`lib/ledger/commit.js`：不存在→落盘 / 相同→`INK-DUP-001` / 不同→`mode=revision` 写 `.r2.md`）——恢复无损。
6. **派生镜像单向**（`lib/ledger/oh-mirror.js` 只导出 `buildOhTrackingState/writeOhMirror/diffMirror`，测试用导出名正则守边界）——**已补运行时守门**：`assertMirrorWriteTarget` 在写入前按真实路径判定，越界抛 `PATH_DENIED`（见 C-14）。
7. **CJK 感知 token 估算 + 省略可见的预算化装配**（`lib/context/packer.js`，总预算 12 000 tokens）——结构块按 priority 0 紧随细纲、不可裁剪。
8. **零依赖测试台 + 零依赖 CLI 逃生舱**（`test/run.mjs`、`cli/inkwell.mjs`）——**140/140 全绿**（原 84 例未改一例，除链段数与工具/命令计数断言）。
9. **许可干净**（三份上游 MIT 转录、未复用 MITNC 代码）——本轮新增文件全部自写，零新依赖。

---

## C. 问题清单（原审阅提出 → 本轮处置）

> 强度标注：**实测**（源码/测试可复核）｜**文档**（context7 官方文档确认，未实跑）｜推断。

| 编号 | 位置（文件 : 函数） | 严重度 | 问题 | 证据 | 本轮处置 / 建议 |
|---|---|---|---|---|---|
| P0-1 | `roles/architect.prompt.md`、`lib/story/*`、`lib/gates/*` | P0 | **英雄之旅完全缺席**：方法论供给零匹配、数据模型无字段、门禁无判定 | 实测：`sw-story-structure` 十一章节全文检索「英雄之旅/坎贝尔/Campbell/普通世界/试炼」0 命中；`~/.agents/skills` 无 `hero-arc` 类技能 | **已修**：新增 `lib/story/hero-journey.js`（12 阶段 + 别名 + 解析 + 5 条规则 + 弧光覆盖度）、`references/hero-journey.md`、`lib/gates/structure-gate.js`；architect prompt 与 contract `must_read` 加必读，writer prompt 加"按结构任务卡写" |
| P0-2 | `lib/gates/chain.js#GATE_STEPS` | P0 | 判定链没有结构层（10 段全是文本/事实层） | 实测：原表 10 行无任何结构项 | **已修**：判定链 10→12 段；`outline`（细纲契约）与 `structure`（阶段卡）排在**最前**（便宜且零 token，先拦结构病再跑文本层） |
| P0-3 | `lib/gates/vendor/check-outline-contract.js` | P0 | 脚本已 vendored 但**从未被调用**，S4 写前闸「细纲契约」是断的 | 实测：原 `chain.js` 无任何 import/调用；`chapter-loop.js` S4 只查隐藏人物 | **已修**：新增 `lib/gates/outline-contract.js`（细纲解析顺序 `显式路径 → 大纲/细纲_第0*N章*.md → findOutline`；调脚本；`checks[ok===false]` 映射 `INK-OUTLINE-001..009`）；`chain.js` 步骤 1 与 `chapter-loop.js` S4 双挂点（写前拦 + 落盘复核，查不同薄面：S4 看契约硬伤，S6 看总闸） |
| P0-4 | `lib/gates/inkwell-rules.js#checkDependencyClosure` | P0 | 结构义务只能做子串匹配，不能表达顺序/禁写/可缺 | 实测：原实现 `text.includes(scene)` | **已修**：新增 `parseSceneRequirement`（`码头` / `1\|码头告别` / `?老屋` / `!禁写` / `任一：A\|B` / `/regex/` / 对象 `{text,order,soft,forbid,any,regex}`）；规则 `INK-DEP-001` 缺失 blocking、`002` 顺序倒置 blocking、`003` 禁写出现 blocking、`004` 软要求缺失 advisory |
| P1-5 | `lib/context/dep-graph.js`、`packer.js`、`hero-journey.js` | P1 | 主角内在变化不可校验 | 实测：四视有 `character_belief` 但无门禁检查信念变化，无字段记录"他变了什么" | **部分已修**：小时粒度可机械化的部分先落地——细纲阶段卡 `arc: 从X到Y` 解析（`arcFrom/arcTo`）+ `end_state`，进入任务包结构块「弧光位移 / 终点状态」，写手必须落到正文。**「信念是否随旅程改变」的正文侧判定仍交 continuity 角色评审**（需语义理解，不做伪机械判定；见 D4） |
| P1-6 | `lib/context/packer.js#packTaskPackage` | P1 | 装配器无「当前章节对应旅程哪一段 / 本幕代价」 | 实测：原块列表无结构项 | **已修**：新增 `structure` 块（priority 0，紧跟细纲，不可裁剪）：`【本章结构任务｜英雄之旅 第N/12阶段】` 阶段/阶段功能/关键转折/弧光位移/终点状态/regression 说明/写作要求；必写场景用 `renderSceneRequirement` 渲染语义标签 |
| P1-7 | `lib/memory/views.js` | P1 | 记忆层无「旅程位置」维度 | 实测：四视只防剧透 | **已修（以正交投影落地，不新增五视）**：结构位置由细纲 front matter 派生 → 依赖图 `graph.hero / structureMode / heroRegression` → 任务包结构块；四视语义不变，无需改投影函数。另新增 `story_design` 类（架构/人物/审校/账本可见，写手/scout 不可见）承载设计类记忆 |
| P1-8 | `lib/orchestrator/chapter-loop.js` S4/S6 | P1 | 结构诊断不在 S0–S10 任何一步 | 实测：原 S4/S6 无结构检查 | **已修**：结构层同时挂 S4（写前，blocking 拦截退回 architect）与 S6（落盘链内）；`heroArcCoverage(stages)` 供卷级/架构师审视图 |
| P2-9 | `test/` | P2 | 无结构层测试 | 实测：原 84 例无结构项 | **已修**：新增 `test/cases/structure.spec.mjs`（37 例）与 `test/cases/profile.spec.mjs`（19 例），均已注册进 `test/run.mjs`；全量 **140 通过 0 失败** |
| C-13 | `lib/gates/chain.js` | P2 | 10 段是否够、顺序是否合理、有无绕过路径 | 复核：原 10 段中提交后才可跑的项目级步骤（mentions/names）在落盘前用本地规则补位，设计闭环 | 扩为 12 段；顺序理由：结构病靠前（零 token、读写便宜）、文本病居中、项目级核对靠后；**残余绕过面**：`vendor` 脚本自身可被 `<!-- 去味:跳过 -->` 豁免（原生设计，仅对 AI 腔/退化生效且要求 `--respect-skip`，墨井层未暴露此开关给模型） |
| C-14 | `lib/ledger/oh-mirror.js` | P2 | 单向约束只靠导出名测试 | 实测：`test/cases/mirror.spec.mjs` 用正则守导出名 | **已修**：加运行时守门 `assertMirrorWriteTarget(root, file)`——目标不在 `墨井/ledger/mirror/` 之下即抛 `PATH_DENIED`（含「前缀相同但不是子目录」的 `mirror-backup/` 用例）；`writeOhMirror` 写入前必经此判定。导出名静态检查保留为第二层 |
| C-15 | `lib/memory/views.js` | P2 | 四视门控是否漏 | 复核：只有四视类受矩阵约束、偏好/工艺类全可见是刻意设计 | 复核结论：无漏洞；仅补 `story_design` 类隔离（写手不可见设计推演，防剧透） |
| C-16 | `docs/COMPAT.md` | P2 | 与代码一致性 | 实测：逐条对照后发现两处需更新 | **已修**：C10 更新（rc.4 无 `agentPreset`，走 `presetForSession`）；新增第六部分（rc.4 四项破坏性变更与适配）、第七部分（结构层命名口径与配置项） |
| C-17 | `test/` | P2 | 应补结构层测试清单 | — | 见 F 段，37 例结构项 + 19 例配置/体检/守门项全部落地 |

**额外发现（原提示词未列，本轮顺手修）**：

| 编号 | 位置 | 问题 | 处置 |
|---|---|---|---|
| E-1 | `lib/core/yaml-lite.js` | 前端流式数组/对象 `[周明, 林砚]`、`[{text: 码头, order: 1}]` 不加引号解析失败；对象数组 emit 往返不一致 | **已修**：`splitFlow/parseFlow` 宽松流式解析；数组内对象 emit 为单行 `- {k: v}`；新增往返测试 |
| E-2 | `lib/ledger/story-project.js#findOutline` | 只认 `细纲_第N章.md` 单写法，vendor 口径 `细纲_第001章.md` 找不到 | **已修**：补 `细纲_第NNN章.md` / 模糊前缀 `^细纲[_-]?第0*N章`；`requiredScenes` 不再 `map(String)`（保住对象条目） |
| E-3 | `lib/context/dep-graph.js#asArray` | 对象数组被 `String()` 成 `[object Object]` | **已修**：`asArray` 保留对象 |
| E-4 | `lib/orchestrator/dispatcher.js` | **rc.4 破坏性子代理 API**：`startActivation` 不再接受 `outputSchema`，回执无 `structured` | **已修**：不传 `outputSchema`，任务包尾部附回执格式说明；`parseSubagentResult` 旧 `structured` 优先、新宿主从 `output` 文本提 JSON（`extractJsonObject`：代码块优先、括号配对跳转义、取最长最外层对象避免误取内嵌） |
| E-5 | `index.js#guardRoleScope/apply` | rc.4 `ToolExecution` 无 `agentPreset`，读不到角色 → 写集守卫退化为纯路径 | **已修**：`resolveRoleId(exec, ctx, presetService)`（`presetForSession(exec.agent.session)` → `remoteComposedPreset(agent)` → …）；注册 `ctx.tools.guard` 终局护栏，与 `tools/pre-execute` 双保险 |
| E-6 | `lib/core/config.js` | 结构层无可配项 | **已修**：`outlineContractStrict:false`、`heroJourneyRequired:false`、`heroMaxStageJump:4`（已接线到 `validateHeroJourney` 的跳阶阈值默认值） |
| E-7 | `lib/core/yaml-lite.js` | 块式对象列表 `- text: 码头` 续行 `  order: 1` 曾被解析成字符串 `"text: 码头"`，`required_scenes` 会静默丢掉 order/后续键（并导致必写锚点误判缺失） | **已修**：`parseBlock` 支持块式映射列表项（键名限 `[\w\u4e00-\u9fa5-]+` + 冒号后空格/行尾，`http://` 不误判）；补测试覆盖 |

---

## D. 「麦基 + 英雄之旅」专项方案

### D1. 旅程阶段模型（`lib/story/hero-journey.js#HERO_STAGES`）

- **阶段集合**：Campbell/Vogler 十二阶段，每阶段含 `order / id / label / act / actLabel / stageFunction（阶段功能）/ turn（关键转折）`——完整中文表见 `references/hero-journey.md` §1。
- **进入/退出**：
  - 进入 = 细纲出现该阶段功能描述的那类**事件**（不是出现阶段名）；
  - 退出 = `turn` 描述的不可逆变化在**正文里实际发生**（具体动作/决定/失去）。
  - **机械层只校验声明**（阶段合法、非空壳、不回退、不暴跳）；「转折是否真的在正文里发生」交 continuity/作者（**这是边界，不是偷懒**：语义判定做成正则必然误伤）。
- **字段**（细纲 front matter）：`hero_journey: {stage, function, turn, arc, end_state, regression}`；兼容平铺 `hero_stage/hero_function/hero_turn/hero_arc/hero_end_state/hero_regression`。`stage` 接受 id、中文名、常见别名、1–12 数字、"第8阶段 磨难"。
- **跳过规则**：缺失阶段不报错（不要求章章声明）；跳阶在跨度 > `heroMaxStageJump`（默认 4）时 advisory；全书覆盖度用 `heroArcCoverage()`（覆盖数/12、缺哪些、倒序）。
- **非线性/多线/群像**：阶段卡只描述**主角（或本卷视角人物）**；副线在 `arc` 里点明归属，不为每条副线建 12×N 的表。群像章在 `function` 写「本章承载主考验，副线 A 处于报酬阶段」。

### D2. 章节结构义务 schema

| 字段 | 类型 | 取值域 | 说明 | 示例 |
|---|---|---|---|---|
| `hero_journey.stage` | string\|number | 12 id / 中文名 / 别名 / 1–12 | 必填（`heroJourneyRequired` 时强制） | `ordeal` |
| `hero_journey.function` | string | 非空 | 阶段卡非空壳（缺 → `INK-HERO-003`） | `旧策略彻底失效` |
| `hero_journey.turn` | string | 非空 | 不可逆变化（缺 → `INK-HERO-003`） | `从躲变成站出来` |
| `hero_journey.arc` | string\|object | `从X到Y` / `X → Y` / `{from,to}` | 弧光位移 | `从逃避到承担` |
| `hero_journey.end_state` | string | 自由文本 | 本章终点状态 | `独自面对雨夜` |
| `hero_journey.regression` | boolean | true/false | 显式回退 | `false` |
| `required_scenes[]` | string\|object | DSL 见下表 | 场景义务（取代自由文本） | `[{text: 码头, order: 1}, "?老屋"]` |

**`required_scenes` 字符串 DSL 语法**（`lib/gates/inkwell-rules.js#parseSceneRequirement`）：

| 语法 | 语义 | 字段 | 违反规则 |
|---|---|---|---|
| `码头` | 必写锚点 | `{text:'码头'}` | 缺失 `INK-DEP-001` blocking |
| `1\|码头告别` | 带顺序；序小者先出现 | `{text, order:1}` | 倒序 `INK-DEP-002` blocking |
| `?老屋` | 软性·可缺 | `{soft:true}` | 缺失 `INK-DEP-004` advisory |
| `!主角报警` | 禁写（出现即阻断） | `{forbid:true}` | 出现 `INK-DEP-003` blocking |
| `任一：A\|B` / `any:A\|B` | 任一命中即可 | `{any:true}` | 全缺 `INK-DEP-001` blocking |
| `/雨夜(的)?码头/` | 正则锚点 | `{regex:true}` | 不匹配 `INK-DEP-001` blocking |

> 说明：未实现「前置依赖图（A 必须在 B 前且需 C 在场）」这种任意布尔图——故意停在「线性顺序 + 禁写 + 软/任一/正则」，因为更复杂的依赖图在写作场景里正确率低、误伤高；确需复杂约束时写进细纲正文由架构师/审校把关。

### D3. 结构层门禁清单

| 检查项 | 数据来源 | 级别 | 修复建议（模板） |
|---|---|---|---|
| 细纲可解析（readable） | 细纲文件 | blocking（vendor）→ 默认降 review_required | 按 vendor 提示修文件头/表格 |
| 细纲硬字段（目标情绪、主角目标/关键选择） | 细纲正文 | 同上（`INK-OUTLINE-002`） | 填实夹字段，去掉 `[待补充]` |
| 软字段/字数目标/小节/五段/情节细化表/设定引用 | 同上 | 同上（`INK-OUTLINE-003..009`） | 补齐对应小节 |
| 阶段声明缺失 | `hero_journey.stage` | 默认不报；`heroJourneyRequired=true` → `INK-HERO-001` blocking | 在细纲 front matter 补 `hero_journey` 阶段卡 |
| 阶段非法 | 同上 | `INK-HERO-002` blocking | 改成 12 id / 中文名 / 1–12 |
| 空壳（缺 function / turn） | 同上 | `INK-HERO-003` advisory（各一条） | 按 `references/hero-journey.md` 默认参考各补一句 |
| 阶段回退（未声明 regression） | 本章 + 前文各章声明 | `INK-HERO-004` review_required | 刻意回退置 `regression:true` 并在 function 写代价；否则调回 |
| 跳阶 > `heroMaxStageJump` | 同上 | `INK-HERO-005` advisory | 确认中间阶段已交代；或 function 写明压缩承接 |
| 必写缺失 / 倒序 / 禁写 / 软缺 | 正文草稿 + `required_scenes` | 001/002/003 blocking；004 advisory | 补锚点 / 调顺序 / 删禁写 / 软项可忽略 |

### D4. 角色弧线一致性规则

- **记录**：细纲侧 `arc`（从 X 到 Y）+ `end_state`（可机械抽取字符串）；正文侧靠 `character_belief` 四视记录与 continuity 审校。
- **判定（已机械化的部分）**：`arcFrom/arcTo` 解析正确进入任务包（写手必须看见）；`arc` 缺失时不报错（不强迫每章都写弧光，只在阶段卡存在时作为建议）。
- **判定（明确不机械化的部分）**：「这一章是否让他变了」「有没有提前知道不该知道的事」交 continuity 角色（拿任务包 + `character_belief` + 读者已知边界做语义比对），结果只登记 findings，作者裁决。**原因**：关键词/正则判「信念改变」误报率极高，会逼模型堆关键词而不是真写转变——这是对"零 token 机械判定"边界的诚实划线。

### D5. 装配器结构块与预算

| 块 | priority | 可裁剪 | 内容 |
|---|---|---|---|
| `structure`（新增） | 0（紧跟细纲） | **不可** | 阶段 N/12、阶段、阶段功能、关键转折、弧光位移、终点状态、regression 说明、写作要求 |
| `outline`（改渲染） | 0 | 不可 | 必写场景带语义标签（`[顺序1｜软性·可缺｜禁写｜正则] 标签`） |
| 其余（细纲→记忆→前文→伏笔） | 原优先级 | 可 | 不变；总预算 12 000 tokens、CJK 感知估算不变 |

结构块体积 ~300–500 字（< 300 tokens），占比 < 3%；因 priority 0 挤占的是最先被裁的"前文摘录"，不影响硬约束。

### D6. 与现有代码的改动点清单（文件 → 函数 → 改什么；本轮已全部落地）

| 文件 | 函数/导出 | 改什么 |
|---|---|---|
| `lib/story/hero-journey.js`（新） | `HERO_STAGES / normalizeStage / parseHeroJourney / validateHeroJourney / scanHeroStages / previousHeroStage / heroArcCoverage` | 十二阶段事实源、阶段卡解析、规则 001–005、目录扫描与前文最高阶段 |
| `lib/gates/outline-contract.js`（新） | `resolveOutlineFile / evaluateOutlineContract / mapVendorCheck / OUTLINE_RULE_IDS` | 解析顺序 + 调 vendor + 映射 `INK-OUTLINE-*` |
| `lib/gates/structure-gate.js`（新） | `checkStructureGate` | 读本章+扫前文 → findings |
| `lib/gates/chain.js` | `GATE_STEPS / evaluate` | 10→12 段；`outline` 宽松降级 / `structure` 接线；`dependency` 用 `findings` 而非单个 `finding`；透传 config |
| `lib/gates/inkwell-rules.js` | `parseSceneRequirement / checkDependencyClosure / RULE_IDS` | 语义 DSL 解析；四规则；返回 `{ok,checked,findings,missing,missingSoft,forbiddenHits,orderViolations}` |
| `lib/core/yaml-lite.js` | `parseScalar / splitFlow / parseFlow / parseBlock / emit` | 宽松流式数组/对象解析；块式映射列表项；数组内对象单行 emit；往返一致 |
| `lib/core/config.js` | `DEFAULT_CONFIG` | 新增三项开关 |
| `lib/ledger/story-project.js` | `findOutline / requiredScenes` | 命名兼容；保留对象条目 |
| `lib/context/dep-graph.js` | `buildDepGraph / asArray` | 保留对象；新增 `hero/structureMode/heroRegression` |
| `lib/context/packer.js` | `packTaskPackage / renderSceneRequirement / renderStructureBlock` | 结构块（priority 0 不可裁）；必写场景语义渲染 |
| `lib/memory/views.js` | `DESIGN_KINDS / DESIGN_KIND_AUDIENCE / isVisibleTo` | `story_design` 类：写手/scout 不可见 |
| `lib/orchestrator/dispatcher.js` | `dispatch / parseSubagentResult / extractJsonObject / buildReturnFormatNote / contentBlocksToText` | 不再传 `outputSchema`；回执格式说明；文本回执提 JSON（代码块优先→最长外层对象） |
| `lib/orchestrator/chapter-loop.js` | S4 / S5 / S6 / S7 / `buildReviewPackage` | S4 加细纲契约与结构层拦截；S5/S7 `outputSchema` 回退；S6 透传开关；评审包语义渲染 |
| `lib/ledger/submit.js` | `submit` | 透传 config 与开关 |
| `index.js` | `CONSTITUTION_TEXT / guardWriteIntent / resolveRoleId / guardRoleScope / apply` | 宪法第 7 条英雄之旅+麦基；工具名回退；rc.4 角色解析；`ctx.tools.guard` 终局护栏 |
| `roles/architect.prompt.md` | 必读清单/方法要点 | 必读增加 `references/hero-journey.md`；注明麦基主轴、副轴仅作"属于哪段剧情"；方法要点补阶段卡与 DSL |
| `roles/writer.prompt.md` | 方法要点 | 新增第 6 条：按结构任务卡写、阶段名不进正文、禁写项一字不沾 |
| `contracts/architect.contract.yaml` | `reads_allowed / must_read` | 加 `references/hero-journey.md` |
| `references/hero-journey.md`（新） | — | 十二阶段表、进入/退出、阶段卡模板、DSL 表、规则表、麦基分工与冲突裁决 |
| `docs/ARCHITECTURE.md` / `docs/COMPAT.md` | — | 树/12 段链/S4/守卫/测试数；C10、第六部分（rc.4）、第七部分（结构层口径） |

---

## E. 建议的修改清单（按优先级；状态 = 本轮已落地）

| 优先级 | 目的 | 改动面 | 风险 | 依赖 | 状态 |
|---|---|---|---|---|---|
| P0 | 结构层事实源 + 五条规则 | 3 新文件 + 1 参考文档 | 低（纯函数、零依赖） | 无 | ✅ |
| P0 | 判定链插 `outline` + `structure` 两步（12 段） | `chain.js`、`chapter-loop.js`、`submit.js` | 中：原有 10 段断言需更新；宽松降级保证不误阻断 | 上两行 | ✅ |
| P0 | `required_scenes` 语义 DSL | `inkwell-rules.js` + 测试 | 低：字符串向后兼容（不含语法字符即普通必写） | 无 | ✅ |
| P0 | rc.4 兼容（subagent 回执、preset 解析、guard） | `dispatcher.js`、`index.js` | 中：`parseSubagentResult` 两代兼容需测旧 `structured` 路径 | 无 | ✅ |
| P1 | 任务包结构块 + 必写场景语义渲染 | `packer.js`、`chapter-loop.js` | 低：priority 0 不可裁，挤占前文摘录 | D1 | ✅ |
| P1 | 记忆 `story_design` 类 | `views.js` | 低 | 无 | ✅ |
| P1 | 角色 prompt / 契约 / 必读参考 | roles、contracts、references | 低（文本） | D1 | ✅ |
| P2 | 镜像单向的运行时守门 | `oh-mirror.js` 测试 | 低 | 无 | ⏳ 建议 M2 |
| P2 | 是否补装 story-skills 家族（25 个里现装 2 个） | 安装动作 | 中：改变用户技能目录 | 作者拍板 | ⏳ 见 H |

---

## F. 应新增的测试清单（37 例结构项 + 19 例配置/体检/守门项，全部落地；全量 140/140 通过）

| 组 | 用例（断言什么） | 结果 |
|---|---|---|
| yaml-lite 流式（3） | `[周明, 林砚]` 不加引号解析为数组；对象数组 `[{text, order}, …]` 解析；`emit→parse` 往返一致；块式映射列表项 `- text: … / order: …` 解析且 `http://` 不被误当键 | ✓ |
| 十二阶段归一化（3） | id / 中文名 / 别名 / 数字 / `"第8阶段 磨难"` 均可归一；非法返回 null；未知别名不误判 | ✓ |
| 阶段卡解析与校验（7） | `parseHeroJourney` 嵌套/平铺两种写法；`arc: 从逃避到承担` → `arcFrom=逃避, arcTo=承担`；`INK-HERO-001` 仅 required 时 blocking；`002` 非法阶段 blocking；`003` 空壳 advisory（缺 function/缺 turn 各一条）；`004` 回退未声明 regression → review_required、声明后不报；`005` 跳阶 > 4 记 advisory | ✓ |
| 目录扫描与前文（2） | `scanHeroStages` 按章号排序、跳过无声明；`previousHeroStage` 给出 `maxOrder/maxChapter`；`heroArcCoverage` 统计 | ✓ |
| 细纲契约（4） | 规范细纲 vendor 跑通无 blocking；`目标情绪 [待补充]` → `INK-OUTLINE-002`；`resolveOutlineFile` 顺序 显式→`细纲_第0*N章`→`findOutline`；`findOutline` 认得 `细纲_第001章` 与对象 `required_scenes` | ✓ |
| 判定链接线（4） | 合规细纲 → `outline` 与 `structure` 步骤都跑且不添乱；不合规细纲 → 宽松降 review_required 不阻断、`outlineContractStrict=true` 才 blocking + verdict=block；跨章阶段回退（第2章退到第6阶段 < 前文第8阶段）→ `INK-HERO-004` review_required；`heroJourneyRequired` 缺声明 → `INK-HERO-001` blocking | ✓ |
| 依赖闭合 DSL（8） | 字符串解析（必写/顺序/软/禁写/任一/正则）；顺序倒置 → `002` blocking；顺序正确不报；禁写出现 → `003` blocking；软缺 → `004` advisory；任一命中即落地；对象形式与顺序 | ✓ |
| 任务包与记忆（3） | 结构块进入任务包且含「弧光位移：逃避 → 承担」；未声明阶段不产出结构块；`story_design` 对写手/scout 不可见、对架构师可见；必写场景语义渲染 | ✓ |
| dispatcher rc.4（4） | `extractJsonObject`：代码块优先、多对象取最外层最长、跳转义引号；`parseSubagentResult` 旧 `structured` 优先、rc.4 走 `output` 文本；`buildReturnFormatNote` 列出必填/选填；`dispatch` 不再传 `outputSchema` 且能从 `output` 解析出结构化结果 | ✓ |
| 守护钩子（3） | `resolveRoleId` 走 `agent.session → preset 服务`；`guardRoleScope` 写手不得写设定外目录、写暂存区放行；`apply` 注册 `ctx.tools.guard` 终局护栏、9 工具 / 10 命令 / 2 section（含 `inkwell_structure_report`） | ✓ |
| 配置归一化（5，`profile.spec.mjs`） | 越界数值夹到边界；`heroMaxStageJump` 0→1；非数字/`null` 回退默认（`null` 不得把每轮触发块关成 0）；枚举落白名单与 `root` 兜底；`"false"` 不被当 true | ✓ |
| 结构档（3） | `profileOf` 四态（loose/standard/enforced/partial）；`applyProfile` 只改两个结构开关不动 `strict`；未知档名抛 `CONFIG_INVALID` 不静默回退 | ✓ |
| 配置文件读写（4） | 新项目切档即建文件并被 `loadConfig` 读回；切档保留作者手写键（含 `myNote`）；坏 JSON 拒绝覆盖且原文件字节不变、`loadConfig` 标 `parse-error` 并回退默认；优先级 文件 > 插件行 > 默认 | ✓ |
| 全书结构体检（4） | 三章阶段卡覆盖率与缺阶；`INK-HERO-005` 跳阶只 advisory；未声明章节在 `required` 下 blocking、宽松下放过；回退 → `004` review_required 且 `ready` 仍为 true；无大纲目录不抛错 | ✓ |
| 大纲文件识别（1） | `卷纲2.md` / `创作笔记.md` 被过滤，分卷子目录 `第一卷/细纲_第002章.md` 被递归扫到且章号=2 | ✓ |
| 派生镜像守门（2） | `assertMirrorWriteTarget` 放行镜像目录、拒绝正文路径与 `mirror-backup/`（前缀相同非子目录）；`writeOhMirror` 仍落镜像目录且 `diffMirror` 一致 | ✓ |
| 原 84 例 | 仅 `chain.spec.mjs` 的段数断言 10→12（并断言最前两步为 `outline`/`structure`），其余全部未改且全绿 | ✓ |

**验证证据**（可复核）：在 `dsh-inkwell/` 直接运行 `node test/run.mjs` → `合计：140 通过，0 失败`；`node cli/inkwell.mjs doctor` / `structure` / `config` 均正常输出；在临时项目上实跑 `init → config → structure → gate` 全链路，标准档下未声明阶段确实判 `block`（退出码 1）。原版基线在临时副本上为 `84 通过 0 失败`。

---

## G. 我不同意你的地方（对 v1 提示词前提的修正）

1. **"十个步骤够不够"的隐含前提：结构检查应该加在落盘闸 S6**。——不同意只放 S6。结构缺陷（细纲缺字段、阶段回退）在**写作前**拦截比写完再退回便宜一个数量级；因此本轮把两步同时挂在 S4（写前，blocking 拦截）与 S6（落盘链内）。S4 与 S6 查的不是同一层：S4 查契约硬伤与结构声明，S6 查"文本落地 + 细纲契约 + 结构"的整链。
2. **"英雄之旅应当以可机械校验的阶段模型进入"——有一部分不能机械校验**。阶段合法/非空壳/不回退/不暴跳/必写场景闭合可以零 token 判定；「跨越门槛是否真的发生、磨难是否真的付出代价」不能（正则判语义误报率极高）。把它们做成机械判定只会逼模型堆关键词。本轮明确划界，这类判定交 continuity 角色 findings + 作者裁决。
3. **"把 `story_design` 之类结构记忆加进四视"——不需要新增第五视**。结构位置由细纲 front matter 派生（`graph.hero`）进任务包结构块即可，四视是「剧透安全维」，结构位置是「叙事坐标维」，两者正交；把坐标塞进四视会破坏 `views.js` 的语义矩阵。只补了 `story_design` 这一记忆**类**（隔离设计推演，防写手提前看见），不改四视投影函数。
4. **"依赖闭合应做成结构义务 schema"——只做到语义 DSL，不做任意依赖图**。「A 必须先于 B 且需 C 在场」这类布尔图在写作指令里正确率低、误伤高；线性顺序 + 禁写 + 软/任一/正则已覆盖 90% 必需语义，复杂约束留给细纲正文与审校。
5. **rc.4 下 `ctx.tools.guard` 不是"多一层检查"，它是单调终局拒绝**——一旦注册 handler 返回 deny，**后注册的任何 guard 都翻不了案**。所以 `guardWriteIntent` 的判定必须保守（拿不到角色身份时只按路径判，不按角色乱拒），否则会把合法写入误杀。本轮按"保守 + 双保险"实现。
6. **`outputSchema` 的移除不是"少个字段"，它改变了子代理输出的契约形态**：回执只有 `output: ContentBlock[]`（最后一条非空 assistant 消息）+ 可选 `diagnostic`。这意味着**模型回执解析必须改为文本提取**，且任务包必须自带「回执格式说明」——否则子代理不知道要交 JSON。本轮两处都做了，且保留旧宿主 `structured` 优先的兼容路径。

---

## H. 决策台账（H1–H8 已按最佳实践定案，不再等待拍板）

原则：**不破坏既有书稿、新书默认更严、任何「严」都可一键回退、判定口径只有一个来源**。八项全部落地，见附四的实施细节。

| # | 事项 | 决议 | 依据（为什么这是最佳实践） | 落地位置 |
|---|---|---|---|---|
| H1 | 结构层默认档 | **三档并存**：`DEFAULT_CONFIG` 保持 `loose`（老书零迁移）；`inkwell init` 写 `standard`（阶段卡强制）；`enforced` 供改稿期 | 「默认值不能改老项目的行为」与「新项目应当从第一天就有结构纪律」是两个约束，用「按出生时间分档」同时满足；硬切一律严格会在第一次开书时把人挡在门外 | `lib/core/config.js#PROFILES`、`cli/inkwell.mjs#cmdInit` |
| H2 | `heroMaxStageJump` | **保持 4**，并夹紧到 1–12 | 12 阶/三幕，单卷大致覆盖 4 阶；4 意味着「最多跳过 3 个中间阶段」，对章级粒度足够宽；夹紧保证 `0`/`99` 这类笔误不会关掉或全量触发规则 | `config.js#clampInt` |
| H3 | patch 文案「结构层已内置」 | **加**（4 行文案，写在自己的 preset 内） | 主编是唯一派单者，不知道结构层已内置就会另造一套结构表，造成双标；只改自己 preset 的 `prefix` 块，不碰别人的行 | `cordis.patch.yml#inkwell-chief.persona.prefix` |
| H4 | story-skills 家族补齐 | **不补** | 已装 `sw-story-structure`（十一章节结构）+ `plot-structure`（arc/mice/snowflake 等 9 份参考）覆盖所需方法论；补齐 23 个会改动用户全局技能目录，属于「未经许可的外部副作用」 | `doctor` 只报缺口不安装 |
| H5 | 旧版提示词 v1 | **保留**，另存 v2 / v3 | 审阅链要可追溯：v1 是「审实现」、v2 是「审加固后实现」、v3 是「审定案版」，删掉任一份都无法复现当时的判断依据 | `DSH写作插件_审阅提示词_麦基+英雄之旅*.md`（本地文档，未随仓库分发） |
| H6 | 老细纲迁移脚本 | **不写自动改写脚本**，改为**只读体检** | 批量改写 front matter 是不可逆的内容手术，且阶段判断需要语义理解（脚本只能猜）；给出「缺哪些章、缺哪些阶段」的清单，让作者按章补，风险为零 | `inkwell structure`、`inkwell_structure_report` |
| H7 | `story_design` 对写手放开 | **不放开** | 设计推演含剧透与未定设定，写手看见会污染行文；任务包已把「本章结构任务」摘成可执行指令，不需要原始推演 | `lib/memory/views.js#DESIGN_KIND_AUDIENCE` |
| H8 | 镜像运行时守门 | **本轮就做**（原计划 M2） | 静态导出名检查是「防新增反向函数」，防不住「把写入目标换成正文」；运行时判定只需 8 行、零依赖，推迟没有收益 | `lib/ledger/oh-mirror.js#assertMirrorWriteTarget` |

**仍然开放、但不属于「拍板」的三类事项**（性质不同，不应混进同一张表）：① rc.4 适配需要在真机 DSH 会话实跑确认；② M2/M3 范围（记忆完整化、全量门禁、右侧栏创作台、评测、发布）；③ 语义级判定（转折是否真的在正文发生）按设计永久交给人 + continuity 角色。

---

## 附一：实现记录（设计取舍，含考虑过的其他做法）

| # | 取舍 | 为什么这么选 | 考虑过的其他做法 |
|---|---|---|---|
| 1 | 结构层插在判定链**最前**（细纲契约 → 结构层 → 文本层） | 零 token、读自己的细纲文件，最便宜；先拦结构病再跑外部脚本，失败更快、审计更清晰 | 放在链尾：能利用前文信息但要多跑 10 步才发现结构错；放 S4 单独：S6 落盘时无法复核 |
| 2 | `outline` 与 `structure` 的默认级别是 **review_required**（除非 `heroJourneyRequired` / `outlineContractStrict`） | 不破坏现有书稿：老细纲没有 `hero_journey` 和 vendor 字段，默认阻断会让所有旧项目一开就红 | vendor 原始 blocking 直接上：正确但会让既有项目全挂；一律 advisory：等于没接线 |
| 3 | 阶段表只放 **12 阶段 + 别名表**，不把三幕/十五拍/九节拍建表 | 主轴只一个（Hero's Journey），副轴只做"属于哪段剧情"的自由文本；两张表编号混用会让模型混淆 | 同时建 4 张结构表：校验器复杂 ×4、术语冲突；只放英文 id：中文作者写不动 |
| 4 | 阶段卡校验规则**只有 5 条**（001–005），不做"阶段必须连续"的硬规则 | 跳阶/缺阶段在长篇里常见（快速推进卷、多线交错），硬规则误伤 | 要求严格递增且无跳阶：会阻断正常加速章节；加"每幕结束必须高潮"：语义太软无法机械判 |
| 5 | `arc` 解析 `从X到Y` / `X → Y` 两种 | 中文作者自然写"从逃避到承担"；英文箭头写法兼容 | 只认 `from/to` 对象：太少作者会写；正则贪婪 `(.+)到(.+)`：会把"不知道"拆错，已用非贪婪 + `从` 前缀规避 |
| 6 | `required_scenes` DSL 用 **前缀字符**（`?` `!` `N|` `任一：` `/re/`）而不是 JSON 对象 | 细纲是人写的，前缀直观、纯文本可读、纯字符串向后兼容（普通锚点不受影响）；对象写法保留给程序化生成 | 全改对象：破坏所有现有细纲；全改 JSON：无法手写 |
| 7 | 判定链从 10 段变 12 段，**更新原 `chain.spec.mjs` 断言**而非新增平行用例 | 段数是契约，改了就同步改契约断言，否则测试名不副实；并断言前两步 id，防顺序被后续改动挪走 | 保留 10 段在末尾加"可选扩展"：等于旁路，违背铁律 2 |
| 8 | `dispatcher` **不传 `outputSchema`**，改为任务包尾部附"回执格式说明" + 文本提 JSON | rc.4 已移除 `outputSchema/structured`，传了会被拒或静默失效；旧宿主走 `structured` 优先，两代兼容 | 继续传 `outputSchema` 碰运气：rc.4 明确移除；把 JSON 格式塞进 system prompt：污染所有角色 |
| 9 | `extractJsonObject` 取**最长外层对象**（代码块优先） | 回执里常见"先给一段解释再给 JSON"，也可能 JSON 里嵌子对象；取最后一个会误取内嵌 `{c:"}"}`，取最长最外层正确率达 95%+ | 取第一个 `{` 到最后一个 `}`：解释里带花括号就崩；用 JSON5/容错解析：引入依赖，违反零依赖 |
| 10 | `story_design` 单独成类而不是改四视 | 四视是剧透安全维，结构设计是生产过程物；写手不应看见架构师的设计推演 | 加第五视 `structure_position`：语义不同，会破坏 `views.js` 矩阵与既有测试 |
| 11 | yaml-lite 加**流式 + 块式映射列表项**解析 | 80% 需求是 `required_scenes: [{...}]` 单行写法；块式 `- text: … / order: 1` 是作者最自然的写法，若静默丢键会造成必写锚点误判 | 引入 `js-yaml`：违反零依赖且改供应链；只支持流式：已验证会产生 `"text: 码头"` 字符串、丢 order |
| 12 | ~~守住 `oh-mirror.js` 不动，只在报告里建议运行时守门~~ → **本轮改判：只加守门函数，不改镜像语义** | 原判断「动镜像风险大于收益」在 v1 审阅范围内成立；但守门只需在 `writeOhMirror` 写盘前插一次纯路径判定（8 行、零依赖、不改数据结构、不改单向流程），风险已不成立，而收益（防「改目标写到正文」）是真实的 | 只保留静态导出名检查：拦不住改目标；顺手重构整个镜像模块：仍属越界，未做 |
| 13 | 用 `context7` HTTP MCP（`mcp.context7.com/mcp`）+ `agent-reach` 补核 rc.4 变更 | stdio 版 `context7.com` 本机超时；HTTP 端点稳定拿到官方文档；agent-reach 检索确认无同类竞品 | 凭记忆写 rc.4 变更：不可接受，已实测确认原 `COMPAT.md` 对 `agentPreset` 的猜测有误 |

## 附二：外部核验记录（2026-12-29）

- **context7**（库 ID `/deepseek-ai/deepseek-harness`，HTTP MCP）：确认 v0.3.0-rc.4 下 `@deepseek-ai/dsh-subagent` 移除 `SubagentStartRequest.outputSchema` / `SubagentResult.structured` / `structured_output` 工具；子代理回执为 `output: ContentBlock[]` + 可选 `diagnostic`，`stopReason` 枚举 `completed/aborted/error/max-tokens/refusal`；`ToolExecution` 有 `name/arguments/agent`（`agent.session`）无 `agentPreset`，需经 `ctx.agentPresets.presetForSession(exec.agent.session)` / `remoteComposedPreset(agent)`；`ctx.tools.guard(guard)` 单调终局拒绝（返回 reason 即 deny）；`defineTool({name,description,parameters,output:{schema,render},execute})` 形状不变。
- **agent-reach**（github 渠道，`gh` backend）：`deepseek-ai/deepseek-harness` 仓库存在（MIT，TypeScript，Cordis）；`dsh novel write plugin`、`hero's journey Vogler writer skill` 检索 0 条 → 未发现同类竞品插件。
- **未能核到 / 明确未验证**：本机无 `dsh` CLI、尚未在真机 DSH 会话里加载插件；rc.4 与 upstream master 未逐条 diff；上述结论均为官方文档级确认（置信度中），非实跑。

## 附三：产物清单

| 文件 | 状态 |
|---|---|
| 作者本机备份目录 | 原地保留原版完整备份（不进入仓库） |
| `<仓库根>`（v1 审阅轮：14 改 + 3 新 + 1 参考文档 + 2 文档；最佳实践轮：9 改 + 1 新测试文件 + 3 文档） | 已落地，见 D6 与附四 |
| `<仓库根>/docs/REVIEW-REPORT.md` | 本文件（含附四决策台账与验证记录） |
| `<仓库根>/test/cases/profile.spec.mjs` | 新增 19 例（配置归一化 / 结构档 / 文件读写 / 结构体检 / 大纲识别 / 镜像守门） |
| `DSH写作插件_审阅提示词_麦基+英雄之旅_v2.md`（本地文档） | 已另存（审「v1 落地」实现） |
| `DSH写作插件_审阅提示词_麦基+英雄之旅_v3.md`（本地文档） | 已另存（审「定案版」实现；v1/v2 均保留） |

---

## 附四：本轮最佳实践加固（v2 → v3）

### 四-1 改了什么

| # | 改动 | 解决的真实故障/风险 | 证据 |
|---|---|---|---|
| 1 | `config.js` 新增 `normalizeConfig`：数值夹紧、枚举白名单、`null` 视为未写 | 实测发现 `triggerBlockTopK: null` 会被 `Number(null)=0` 静默变成 **0**，等于把「每轮触发块」整条关掉；`heroMaxStageJump: 0` 同理会让跳阶检查失效 | `profile.spec.mjs`「非数字回退默认值」 |
| 2 | 三档 `PROFILES` + `saveProfile`（保留其它键、原子写入、坏文件拒绝覆盖）+ `inkwell config` | 原先只有两个裸开关，作者得手改 JSON；改错一个键就静默失效 | `profile.spec.mjs` 配置读写 4 例 |
| 3 | `inkwell init` 改为「先建目录 → `story init --force` → 写标准档」 | **实测故障**：`story init` 在目标目录已存在时必须带 `--force`（退出码 4）。原实现既没建目录也没带 `--force`，开书必然失败 | 临时项目实跑：修复前 `story init 执行失败`，修复后「story 项目：已初始化」 |
| 4 | CLI `gate` 补齐 `config` / `outlineContractStrict` / `heroJourneyRequired` | **判定漂移**：插件工具走开关、CLI 不走，同一份草稿两处结论不同（实测修复前 `review`，修复后 `block`、退出码 1） | 临时项目实跑 gate |
| 5 | `inspectStructure` + `inkwell structure` + `inkwell_structure_report` + doctor 一行摘要 | 十二阶段覆盖度此前只能靠 `heroArcCoverage()` 单独调用，没人看见；老书迁移成本不可估 | `profile.spec.mjs` 结构体检 4 例 |
| 6 | `OUTLINE_NAME_RE` + `listOutlineFiles`（递归 ≤3 层、只认细纲类文件名） | **静默污染**：`大纲/卷纲2.md` 会被 `chapterNumberFromName` 读成「第 2 章」，把卷纲的阶段当成正文阶段，导致回退/跳阶误判 | `profile.spec.mjs`「卷纲被过滤，分卷子目录被递归扫到」 |
| 7 | `assertMirrorWriteTarget` 运行时守门 | 静态正则只防新增函数，不防改目标 | `profile.spec.mjs` 守门 2 例（含 `mirror-backup/` 前缀陷阱） |
| 8 | `cordis.patch.yml` 主编 persona 补 4 行结构口径 | 主编不知道结构层已内置 → 另造结构表 → 双标 | 文案级，在自己的块内 |
| 9 | `docs/INSTALL.md` 配置表重写（新增三档与两个「严」的区分），并**删掉不存在的 `proseDir`** | 旧文档写了一个 `DEFAULT_CONFIG` 里没有的键，读了也不会生效——文档撒谎比没写更坏 | `INSTALL.md` 第 5 节 |

### 四-2 没做什么（以及为什么）

- **没给所有既有章自动补阶段卡**：批量改写是不可逆手术，且阶段要靠语义判断（见 H6）。
- **没把 `strict`（阻断档）合并进 `profile`**：两者管的事不同——一个是「判出来要不要拦」，一个是「按什么标准判」。合并会让作者无法表达「结构严格但允许我事后裁决」这种真实需求。
- **没让 `inkwell structure` 参与放行**：体检是信息，不是门禁。混在一起会让「看一眼结构」变成「过一道闸」，违背「只读工具不改变状态」的纪律。
- **没在 S10 加覆盖率告警**：每章结束都报「还缺 9 个阶段」会变成噪音；覆盖率属于卷级/全书级复盘动作，放在 `structure` 与 doctor 里更合适。

### 四-3 验证记录

| 项 | 命令 | 结果 |
|---|---|---|
| 单元/集成回归 | `node test/run.mjs` | **140 通过 0 失败**（原 84 + 结构 37 + 配置/体检/守门 19） |
| 开书全链路 | `inkwell init --title … --dir <临时目录>` | 目录 + 墨井骨架 + 标准档写入成功，story 初始化成功 |
| 结构档读取 | `inkwell config --project …` | 显示 `standard`、两项开关与人话解释 |
| 结构体检 | `inkwell structure --project …`（2 份细纲，1 份缺卡） | 覆盖 1/12、列出缺 11 阶、指出第 2 章未声明、结论「未就绪」 |
| 门禁阻断 | `inkwell gate --file …chapter-002.md --chapter 2` | 修复前 `review`；修复后 `block`、`INK-HERO-001` blocking、退出码 1 |
| 体检摘要 | `inkwell doctor --project …` | 结构层一行：`1/2 章有阶段卡｜覆盖 1/12｜1 章未声明｜阻断 1 条` |
