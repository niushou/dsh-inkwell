# 安装说明（INSTALL）

> 适用宿主：DeepSeek Harness Desktop / CLI **`0.3.0-rc.4`、`0.3.0-rc.5`、`0.4.0-rc.1`、`0.4.0-rc.2`**（子代理结构化回执按**运行时能力探测**自适应，不按版本号硬编码，详见 `docs/COMPAT.md` 第六、八部分）。
> 本机桌面版安装目录因人而异（Windows 常见为安装时选择的目录）。很多环境 PATH 里**没有**全局 `dsh` 命令，此时可直接用桌面版自带的 CLI 可执行文件**绝对路径**调用（见下文「两种安装方式」）。
> 运行要求：Node `>=22`（`package.json` `engines.node`）；插件 `"private": true`、零运行时 `dependencies`（不引任何第三方运行时依赖，也不含 MITNC 许可代码）。

---

## 0. 安装前体检（纯本地、只读，不装宿主也能跑）

在插件目录 `<仓库根>` 下执行：

```powershell
cd '<仓库根>'
node cli/inkwell.mjs doctor --json
node cli/inkwell.mjs --help
```

`doctor` 与模型工具 `inkwell_doctor`、斜杠命令 `/inkwell-doctor` 共用同一份 `runDoctor` / `formatDoctor` 实现，报告：技能/story CLI 路径与版本、story-skills 家族缺口、vendor 门禁脚本、角色契约校验与账本状态。**体检只读，不会替你安装外部 skill 或改宿主 profile。**

---

## 1. 装进 DSH（官方 bundle 通道）

### 1.1 用桌面版自带 `dsh` CLI 安装（推荐先核对子命令）

先查看当前 CLI 的真实参数（不同 rc 小版本子命令参数可能有微调）：

```powershell
& '<DSH 安装目录>/' plugin --help
& '<DSH 安装目录>/' plugin add --help
```

标准 bundle 安装形式（`<profile>` 换成你的目标 profile 名，例如 `desktop` 或隔离测试 profile）：

```powershell
# 方式 A：直接装本地目录（含 package.json 的那一层）
& '<DSH 安装目录>/' plugin --profile <profile> add '<仓库根>'

# 方式 B：先打 tgz 再装包文件（更接近分发形态，推荐）
cd '<仓库根>'
npm pack
& '<DSH 安装目录>/' plugin --profile <profile> add '<仓库根>\dsh-inkwell-0.1.0.tgz'
```

> 若 `plugin add --help` 显示 `plugin` 全局选项 `--profile` 位置不同，以 `--help` 输出为准（Cordis/Commander 类 CLI 通常支持 `dsh --profile <name> plugin add ...` 或 `dsh plugin --profile <name> add ...`）。

### 1.2 用桌面 GUI 安装

1. 打开 DSH Desktop → **Plugins** 面板。
2. **Add plugin** → 选择本地目录 `<仓库根>`（选**含 `package.json` 的那一层**，不是父目录）。
3. 装完后**新开一个会话**——preset 与插件变更只对新会话生效。

### 1.3 分发包（`npm pack`）内容与 `private: true` 说明

`package.json` 声明 `"dsh": { "bundle": { "patch": "./cordis.patch.yml" } }`，宿主安装 bundle 时自动读取并叠加该 patch。

`package.json` 的 `files` 白名单固定为（**不含** `test/` 与开发用 `scripts/`，这是刻意设计，不是漏打包）：

- `index.js`
- `cordis.patch.yml`
- `lib/`
- `roles/`
- `contracts/`
- `presets/`
- `cli/`
- `docs/`
- `LICENSES.md`
- **`references/`（随包安装，`references/hero-journey.md` 在包内可直接读取）**

`"private": true` 的作用是**防止误 `npm publish` 到公共 registry**，不影响 `npm pack` 生成 `.tgz` 或通过 `file:` / 本地路径 / `.tgz` 安装到 DSH。

### 1.4 `cordis.patch.yml` 叠加纪律与 `id` 幂等性

墨井的 patch 文件严格遵守以下规则：

- **只 `- insert` 增量行，绝不覆盖宿主已有行**：不改动 `agent-default-model`、`ui-settings-*`、`agent-preset-registry` 或用户其它插件行。
- **不重复插入 `agent-preset-registry` 行**：该行由宿主基础包提供，重复插入会造成重复注册。墨井只新增 1 个插件本体行（`id: inkwell`）和 8 条独立 preset 行（`id: preset-inkwell-chief`、`preset-inkwell-architect`、`preset-inkwell-characterizer`、`preset-inkwell-scout`、`preset-inkwell-writer`、`preset-inkwell-continuity`、`preset-inkwell-lint`、`preset-inkwell-keeper`），默认 preset 仍由作者在设置里选择。
- **Loader 行 `id` 幂等与重装**：同一 profile 内 Loader 行 `id` 必须唯一。重复把同一份 patch 插进同一个 profile 的清单（而不是走 `plugin add` 更新包）会造成 `id: inkwell` / `preset-inkwell-*` 行冲突。重装/升级请用 `plugin add` 覆盖安装或先在 Plugins 面板移除旧安装再装新版。
- **区分两类「重名」错误**（不要混为一谈）：
  1. **Loader 行 `id` / 工具名 / 命令名重复**：属于插件组合层冲突（`commands.register` 同名直接抛错，`toolName` 在同一作用域重复注册冲突）。墨井 11 个模型工具与 12 个斜杠命令名全局固定且唯一，preset 内只挂委派工具 `inkwell_<role>`（仅 chief 有 7 个），不与模型工具同名。
  2. **`DUPLICATE_AGENT_NAME`**：属于**同一父 agent 创建的兄弟子代理 `name` 重复**（上游 `packages/subagent/subagent/src/names.ts` L94–98），与 Loader 行 `id` 无关。上游在省略 `name` 时自动分配 `agent-1` 等空闲名；墨井调度器派单不传易撞车的固定兄弟 `name`（用 `label` 作人类可读标签），避免同名冲突。

### 1.5 隔离临时 profile 验证（不碰真实 `~/.dsh` 的安全测法）

要给新宿主版本做验证又不想碰你日常使用的 `~/.dsh` 配置与凭据，请把**所有** home/缓存环境变量重定向到全新的临时目录（PowerShell 示例）：

```powershell
$iso = Join-Path $env:TEMP ('inkwell-host-' + [guid]::NewGuid().ToString('N').Substring(0,8))
New-Item -ItemType Directory -Force -Path $iso, "$iso\dsh-home", "$iso\profile", "$iso\appdata", "$iso\localappdata" | Out-Null
$env:DSH_HOME = "$iso\dsh-home"
$env:HOME = $iso
$env:USERPROFILE = $iso
$env:APPDATA = "$iso\appdata"
$env:LOCALAPPDATA = "$iso\localappdata"
# 测试期间禁止继承真实 API key（按需给本地 mock server 的假 key）：
Get-ChildItem Env: | Where-Object { $_.Name -like '*_API_KEY' } | ForEach-Object { Remove-Item ("Env:" + $_.Name) }

& '<DSH 安装目录>/' plugin --help
# 在上述隔离 env 下安装到临时 profile，验证完成后删除 $iso 整个目录即可
```

注意：桌面版运行时若从 `USERPROFILE\.dsh` 推导路径而非只读 `DSH_HOME`，上面把 `USERPROFILE` 与 `HOME` 同时指到隔离目录正是为了保证所有推导路径都落在 `$iso` 内。

---

## 2. 装完之后：preset 与 14 个斜杠命令

1. **新开一个会话**（必须）。
2. 在会话的 preset 选择器里选 **「墨井·主编」**（`id: inkwell-chief`）。墨井**不替你改 profile 默认 preset**，也不覆盖 `agent-preset-registry`。
3. 斜杠命令共 **14 个**（`index.js` 的 `COMMANDS`，命令名全小写，各自接独立业务 handler，**不作为模型工具暴露给模型**）：

| 斜杠命令 | 用途 |
|---|---|
| `/inkwell` | 总入口：当前作品、账本修订号与待裁决候选稿概览（或按中文短语提示操作） |
| `/inkwell-doctor` | 墨井体检（等价于模型工具 `inkwell_doctor` 与 CLI `doctor`） |
| `/inkwell-structure` | 全书英雄之旅结构体检（只读） |
| `/inkwell-init` | 开书：建立 story 项目骨架与墨井目录 |
| `/inkwell-write` | 写第 N 章：写前闸检查并装配本章任务包 |
| `/inkwell-review` | 对草稿跑统一门禁与所附审校回执，进入候选区待裁决 |
| `/inkwell-ledger` | 账本修订号、delta 摘要与派生镜像一致性 |
| `/inkwell-clues` | 本章伏笔看板与待回收线索 |
| `/inkwell-memory` | 按会话角色投影只读检索记忆 |
| `/inkwell-resume` | 跨会话恢复最近运行、待裁决候选稿与下一步指令 |
| `/inkwell-ack` | **作者本人**签发放行凭据（须给非空理由、绑定候选稿 SHA256） |
| `/inkwell-commit` | **作者本人**晋升已获放行的候选稿并执行账本提交事务 |
| `/inkwell-cancel` | 取消派单租约：按章号或 runId 释放并尝试中断对应子代理（`--all` 释放全部） |
| `/inkwell-runs` | 运行态：列出活跃派单租约与最近委派留痕（含契约注入与回执校验结果） |

> **模型工具 vs 斜杠命令分工**：模型可见的墨井工具是 13 个（`MODEL_TOOLS`），14 个斜杠命令（`COMMANDS`）是作者交互入口。放行（`ack`）只认作者通道；模型工具 `inkwell_decision_record` 只记录 `by: 'model'` 的提案日志，永远不写 `acks.json`。
>
> **headless 限制**：CLI `dsh` 的纯 headless 非交互执行不一定提供 UI 斜杠命令输入适配器；在无 UI 适配器的 headless 环境下用终端 CLI `node cli/inkwell.mjs ack ...` 代替（属代码契约与单测覆盖范围，headless 斜杠命令触发能力以 `docs/COMPAT.md` W7 回填状态为准）。

---

## 3. 开一本书

```powershell
node cli/inkwell.mjs init --title '书名' --dir 'C:\...\书目录'
```

或在新会话里用 `/inkwell-init` / 直接说「用墨井开书」。开书会建立 story 项目骨架与墨井目录（`墨井/` 配置与审计目录、`.inkwell/staging/` 草稿暂存、`.inkwell/work/` 角色工作区）。

- `init` 在 story CLI 可用时调用 `story init <书名> --dir <目录> --force`（`--force` 只补缺失骨架文件，从不覆盖已有文件）；story CLI 不可用或失败时仍建立墨井基础目录并给出明确提示。
- **新书默认写入 `standard`（标准结构档）**：细纲必须声明英雄之旅阶段卡（`heroJourneyRequired: true`），细纲契约 vendor blocking 暂降为 `review_required`（`outlineContractStrict: false`）。
- **插件加载时的代码默认值是 `DEFAULT_PROFILE = 'loose'`**（两个结构开关均 `false`）：不主动 `init` 或切档的既有书稿零迁移成本。

---

## 4. 不装插件也能用：终端 CLI（方案 C 逃生舱）

CLI 与插件共用同一份 `lib/` 和**同一条判定链**（`buildGateInput` + `evaluate`）。CLI **共 8 个子命令**（`cli/inkwell.mjs` L457 `known` 集合）：`doctor`、`gate`、`memory`、`init`、`config`、`structure`、`ack`、`promote`。

> **注意**：CLI **没有 `commit` 子命令**（输入 `node cli/inkwell.mjs commit` 会报 `未知子命令` 并以 exit 2 退出）。作者晋升候选稿用 `promote`（内部调用 `promoteCandidate` 执行候选稿晋升、旧版快照与账本晋升流程）；完整账本提交事务（含派生镜像与记忆抽取）在会话内由作者 `/inkwell-commit` 或获授权的 `inkwell_chapter_commit` 受控入口完成。shell 守卫同时拦截模型经 shell 调用 `ack/promote/commit/init/config` 的任何尝试。

所有 `--project` / `--file` 相对路径解析：`--file` 相对 `--project` 根解析（不按终端 cwd 漂移）。

### 4.1 只读与配置命令

```powershell
node cli/inkwell.mjs doctor --project <书目录> --json
node cli/inkwell.mjs structure --project <书目录> --required=true   # 全书结构体检（只读）
node cli/inkwell.mjs gate --file chapters/chapter-01.md --project <书目录> --json
node cli/inkwell.mjs gate --file .inkwell/staging/draft.md --chapter 1 --outline 大纲/细纲_第001章.md --for-commit
node cli/inkwell.mjs config --project <书目录>                        # 只读查看生效配置（--json 可机读）
node cli/inkwell.mjs config --project <书目录> --profile standard
node cli/inkwell.mjs config --project <书目录> --outline-contract=true
node cli/inkwell.mjs config --project <书目录> --hero-required=false
node cli/inkwell.mjs config --project <书目录> --strict=false          # 也支持 --strict=false 或 --no-strict
node cli/inkwell.mjs memory search --project <书目录> --query '码头'
node cli/inkwell.mjs memory write --project <书目录> --file rec.json
```

布尔参数解析支持 `--k true` / `--k=true` / `--flag` / `--no-flag`（`--outline-contract` 与 `--hero-required` 非法值如 `yes` 会被拒绝并 exit 1）。

### 4.2 作者放行 `ack` 与晋升 `promote`

```powershell
# 1) 查看候选稿与门禁 finding（或从 review 返回里拿 candidateId 与 candidateSha256）
node cli/inkwell.mjs gate --file .inkwell/candidates/<candidateId>.md --project <书目录> --json

# 2) 作者本人签发放行凭据（三种 sha 参数写法等价，任选其一；也可用 --file 直接对候选稿算 SHA256）
node cli/inkwell.mjs ack --rule INK-GATE-COVERAGE --chapter 6 --project <书目录> `
  --scope chapter --candidate-sha256 <64位sha256> --reason '已核对，本章按离线环境放行' --json

# finding 级放行：指定 --scope finding --fingerprint <finding的64位sha256>
node cli/inkwell.mjs ack --rule INK-HERO-004 --chapter 6 --project <书目录> `
  --scope finding --fingerprint <64位fingerprint> --candidate-sha256 <64位sha256> --ttl-hours 24 --reason '倒叙为有意安排'

# 3) 放行后晋升候选稿
node cli/inkwell.mjs promote --candidate <candidateId> --project <书目录> --mode append --json
```

**`ack` 参数与约束**：
- 必填：`--rule <规则编号>`、`--chapter <章号>`、`--reason "<非空理由>"`。
- 稿件哈希来源（三选一）：`--sha256` / `--candidate-sha256` / `--candidate-sha`（**三个别名完全等价**，内部按 `sha256 || candidate-sha256 || candidate-sha` 取值）或直接给 `--file <文件路径>` 自动计算其文本 SHA256。`ack` 凭据绑定该 `candidateSha256`：**改一个字节哈希变了，凭据即失效**。
- `--scope` 只接受 **`chapter`** 或 **`finding`**：
  - 不传 `--scope` 时：给了 `--fingerprint` 默认 `finding`，否则默认 `chapter`。
  - **禁止 `scope: 'project'` 永久放行**：传 `--scope project` 会被 `issueAuthorAck` 判为非法并抛 `ACK_INVALID`（exit 2）。也不存在无限期放行——凭据总有 `expiresAt`（默认取配置 `ackTtlHours: 168` 小时，可用 `--ttl-hours` 调整），过期后自动失效需重新裁决。

**退出码精确表**（`cli/inkwell.mjs`）：

| 子命令 | exit 0 | exit 2 | exit 1 |
|---|---|---|---|
| `doctor` | 体检 `healthy === true` | 参数/用法错误、未知配置键或非法 `--profile`（`CONFIG_INVALID` 走通用 catch 时见备注） | 体检 `healthy === false`（配置/账本/`acks.json` 损坏、契约或门禁脚本缺失；`--json` 同样非零），或一般执行异常（非 `ACK_INVALID`） |
| `structure` / `config` / `memory` / `init` | 正常完成 | 参数/用法错误、未知配置键或非法 `--profile`（`CONFIG_INVALID` 走通用 catch 时见备注） | 一般执行异常（非 `ACK_INVALID`） |
| `gate` | `verdict === 'pass'` | `verdict === 'review'`；或缺 `--file` 等参数用法错误 | `verdict === 'block'` 或 `'unavailable'`；或门禁输入构建失败（fail-closed） |
| `ack` | 成功签发（输出 `expiresAt` 与绑定 SHA256 前缀） | 用法缺 `--rule`；`ACK_INVALID`（含空 `--reason`、`scope` 非 `chapter/finding`、sha 格式非法等） | 其它 I/O 或内部异常 |
| `promote` | `result.ok === true` | 缺 `--candidate`（`INVALID_ARGS`）；或 `status === 'awaiting_author'` / `verdict === 'review'` | 其它晋升失败（`block` / 门禁不过 / 冲突等） |
| 未知子命令 / `--help` | `--help` 为 0 | 未知子命令为 2 | — |

> 备注：`main` 的通用 `catch`（L475–480）只把 `code === 'ACK_INVALID'` 映射为 exit 2，其它抛出异常（如 `saveProfile` 抛出的 `CONFIG_INVALID` 未知结构档）映射为 exit 1；参数层面的布尔解析失败（如 `--outline-contract=abc` 使值不是 boolean）由 `cmdConfig` 显式 `throw` 后走同一 catch（exit 1），缺参数用法打印处显式置 exit 2。脚本化集成时请同时检查退出码非 0 即失败（不要只判 `!== 1`）。

---

## 5. 配置：三层优先级、两个「严」与全部合法键

### 5.1 三层合并优先级

`DEFAULT_CONFIG`（代码默认值） → **插件行 `config`**（`cordis.patch.yml` 里对应 Loader 行的 `config` 字段，经宿主传给 `apply(ctx, config)` 的第二参 `config`） → **项目文件 `墨井/config.json`**（**文件优先**）。

合并后经 `normalizeConfig` 归一化：数值越界夹到合法区间、枚举落回白名单、`null` 视为「没写」。注意 `mergeConfig`（`config.js` L109–120）**只合并 `DEFAULT_CONFIG` 里已有的标量键**（string / number / boolean），不认识的对象键不会通过合并生效；经 `saveConfigPatch` 写入未知键则直接抛 `CONFIG_INVALID`（防笔误静默丢掉检查）。

### 5.2 默认配置值与含义（与 `lib/core/config.js` L19–61 一致）

| 键 | 默认值 | 含义 / 合法范围 |
|---|---|---|
| `strict` | `true` | **阻断档**。见下方「两个严」详表 |
| `root` | `'.inkwell'` | 墨井工作区根目录名（非绝对路径） |
| `proseDir` | `'chapters'` | 正文生效稿单层目录名（只允许单层安全目录名，禁止 `.`/`..`/路径分隔符、隐藏目录与保留结构名 `大纲`/`设定`/`characters`/`continuity`/`plot`/`账本`/`追踪`/`story.md`/`style-sheet.md`；**读写口径一致**：`listChapters`/`readChapter`/`commit`/`charactersOf` 都读配置里的 `proseDir`，不再写死 `chapters/`。story CLI 自身约定读 `chapters/`，非必要不要改） |
| `cliAutoDetect` | `true` | 是否自动探测 story CLI |
| `memoryBudgetBytes` | `8192` | L0 记忆层字节预算 |
| `taskPackBudgetTokens` | `12000` | 单章任务包 token 上限（夹紧 500–200000） |
| `wordCountTolerance` | `0.15` | 字数容差比例（相对细纲 `target_words`，夹紧 0–0.5；对应判定链 `word-count` 步骤） |
| `maxParallel` | **`2`** | 默认并行上限（**默认是 2 不是 3**，夹紧 1–8） |
| `maxDepth` | `1` | 委派深度上限（角色不得再委派） |
| `collaborationMode` | `'co-write'` | `ai-draft` / `co-write` / `author-draft` |
| `scoutWebEnabled` | `false` | 考据员是否允许联网（默认关闭） |
| `residentBlockBytes` | `1536` | 首轮常驻记忆块字节上限 |
| `triggerBlockBytes` | `2048` | 每轮触发记忆块字节上限 |
| `triggerBlockTopK` | `4` | 每轮触发块最大命中条数 |
| `activeClueLimit` | `15` | 活跃伏笔节选上限 |
| `priorChapterTailChars` | `1500` | 前章结尾摘录字数上限 |
| `heroJourneyRequired` | `false` | 结构开关 A：细纲必须声明英雄之旅阶段卡，缺失 `INK-HERO-001` blocking |
| `outlineContractStrict` | `false` | 结构开关 B：`true` 时细纲契约 vendor blocking 保持阻断；`false` 降为 `review_required` |
| `heroMaxStageJump` | `4` | 同轨相邻声明章允许的最大阶段跨度（夹紧 1–12，超过记 advisory `INK-HERO-005`） |
| `ackTtlHours` | `168` | 作者放行凭据默认有效期（小时），到期写入 `expiresAt` |
| `requireFullCoverage` | `false` | **兼容保留键**：`INK-GATE-COVERAGE` 现固定为 `review_required`，此键不再控制是否升级 |

配置文件损坏（JSON 解析失败）时：`loadConfig` 回退默认值并标 `_fileError`，`inkwell_doctor` 如实报告损坏；同时**护栏对非只读工具 fail-closed 拒绝执行**（`index.js` L263–265），直到修复 `墨井/config.json`。

### 5.3 两个「严」是正交维度，不能互相替代

| 维度 | 控制什么 | 取值 | 切换方式 |
|---|---|---|---|
| 阻断档 `strict` | `blocking` 发现后是否保持 `blocking` 门级 | `true` / `false` | `inkwell config --strict=true`（或改 `墨井/config.json`） |
| 结构档 `profile` | 阶段卡强制与细纲契约强制的组合 | `loose` / `standard` / `enforced`（另有派生显示值 `partial`） | `inkwell config --profile <loose\|standard\|enforced>` |

`strict` 精确行为（`lib/gates/chain.js` L241–247、L711–787）：

- `strict: true`：未 ack 的 `blocking` → `verdict: 'block'`（阻断）。
- `strict: false`：非内部失败的 `blocking` 降级为 `review_required` 并标 `lenient: true`（不是变成纯 `advisory`！）；内部失败（配置损坏、审校协议失败等）**永不降级**。
- **关键点：`review` 与 `INK-GATE-COVERAGE` 在 `strict: true` 和 `strict: false` 下都必须作者 ack 才能晋升**。只要存在未 ack 的 `review_required`，`verdict` 就是 `'review'`，而 `canPromote = !localFailure && verdict === 'pass'`，所以 `canPromote = false`、`canCommit = false`；CLI `gate` 此时退出码为 **2**。作者对对应规则与当前稿 SHA256 执行 `ack` 后，这些 finding 标记 `acked: true`，不再计入未裁决项，才可能变成 `pass`。

结构档组合表：

| 结构档 | `heroJourneyRequired` | `outlineContractStrict` | 显示名 | 适用场景 |
|---|---|---|---|---|
| `loose` | false | false | 宽松 | 既有书稿、试水期（插件默认） |
| `standard` | true | false | 标准 | 新书 `init` 默认。阶段卡强制，细纲契约先提醒 |
| `enforced` | true | true | 严苛 | 成熟项目、改稿期。两者都阻断 |
| `partial`（派生值，**不能**传给 `--profile`） | false | true | **自定义（细纲阻断·阶段提醒）** | 只需细纲契约阻断但不要求英雄之旅阶段卡时：用 `--outline-contract=true --hero-required=false` 得到；`inkwell config` 输出自动显示该标签 |

### 5.4 模型路由说明（默认继承用户模型，不硬编码 flash / max）

- 墨井的 `cordis.patch.yml` 与 preset 配置**一律不写 `agentOptions`**（已写进角色 parity 测试锁死），也不把 `deepseek-flash`、`reasoningEffort: 'max'` 或 `deepseek-account` 写死为默认。子代理默认继承宿主/用户当前的模型路由与 preset 模型配置。
- `deepseek-flash`、`reasoningEffort: 'max'` 本身**不是非法语法**（`reasoningEffort` 取值由 adapter/provider 决定）；真正的问题是硬编码覆盖用户选择、一刀切 `max` 造成成本失控、或指定了未登录 provider（如 `deepseek-account` 未登录）导致模型解析失败。
- 代码层仅在显式传入 `job.agentOptions` 或运行时 `config.subagentModelOverrides[role]`（对象非空）时才向 `startActivation` 透传 `agentOptions`（`dispatcher.js` L490–495）。由于 `墨井/config.json` 的 `mergeConfig` 只合并 `DEFAULT_CONFIG` 标量键，**不建议**往 `墨井/config.json` 手写 `subagentModelOverrides`（会被合并丢弃）；要换子代理模型请优先在宿主 preset/模型设置中配置。

---

## 6. 其它维护项

### 6.1 外部 skill 缺失

墨井把外部 skill（如 `story-long-write`、`plot-structure` 等）视为**可选外部资料**：未安装时 `inkwell_doctor` 与派单契约如实标 `installed: false` / 「未安装」，**不自动下载安装、不编造 skill 内容**。要补齐请从官方/可信来源自行审查后安装到宿主的 skill 发现目录。

### 6.2 升级 DSH

升级前阅读 `docs/COMPAT.md` 第六、八部分的版本矩阵与 7 条已证伪清单。墨井已内置 `outputSchema` 运行时能力探测、`ToolExecution` 会话身份解析与 guard 降级；升级后请新开隔离临时 profile（见 1.5）做一次冒烟，确认 preset 可见性矩阵符合预期再切回正式 profile。

---

## 7. 卸载

1. 用 Plugins 面板移除 `dsh-inkwell`，或执行 `& '<DSH 安装目录>/' plugin --profile <name> remove dsh-inkwell`（具体子命令名以 `plugin --help` 为准）。
2. 墨井不改宿主 `agent-preset-registry`、不改 `agent-default-model`，也不往 `~/.agents/skills` 写文件。宿主自身的 bundle 安装清单记录由宿主卸载流程清理。
3. **书目录内的项目数据不会被卸载删除**：`墨井/`、`chapters/`、`大纲/`、`.inkwell/`（含候选稿与 `.inkwell/versions/` 不可变旧版快照）全部保留在你的书籍目录里，由作者自行决定保留或清理。
