# 贡献指南

感谢你愿意改进墨井。这个项目同时是「写作方法论工程化」和「DSH 插件」两件事，
所以请优先保证**判定可复现**与**真相源不被绕过**，再谈功能多少。

## 1. 环境要求

- Node.js **≥ 22**（仓库内使用 ESM、`node:test`、原子写与符号链接校验）
- 一个可加载插件的 DeepSeek Harness 宿主（桌面版或 CLI），仅端到端手测时需要
- 平台：Windows / macOS / Linux 均可开发；**本地验收脚本**以 Windows 桌面宿主为准

## 2. 快速开始

```bash
git clone https://github.com/niushou/dsh-inkwell.git
cd dsh-inkwell
npm install          # 安装 devDependencies，并自动执行 prepare 生成 lib/client.js
npm run verify       # 校验浏览器产物契约
npm test             # 全量测试（零外部依赖，约 20 秒）
```

`lib/client.js` 是构建产物、**不入库**。首次 clone 后没跑过 `npm install` 时，
涉及浏览器产物的测试会明确报错提示先构建，而不是静默跳过。

## 3. 目录导览

| 路径 | 作用 | 改动注意 |
|---|---|---|
| `index.js` | 宿主接线：13 个模型工具、14 个斜杠命令、宪法文本、pre-execute / guard 钩子 | 新增命令或工具要同步 `docs/ARCHITECTURE.md` 与工具白名单 |
| `lib/gates/` | 唯一判定链（12 步）与自建判据表 `inkwell-rules.js` | `lib/gates/vendor/` 是第三方字节级拷贝，**不要改** |
| `lib/ledger/` | 账本、候选稿、提交事务、派生镜像 | 任何写入必须走既有事务与 CAS |
| `lib/memory/` | 记忆层、提案裁决 | 记忆只是索引，不是真相源 |
| `lib/orchestrator/` | 派单、契约注入、回执校验、子代理编排 | 回执 `evidence` 必须是**单个字符串** |
| `lib/reading/` | 成书阅读：状态文件、章节聚合、候选稿读取 | 只读正文，写入仅限 `.inkwell/reading/state.json` |
| `lib/ui/` | `/inkwell --ui` 桥接后端 | 新增 op 要过路径与权限校验，不接受客户端传 root |
| `client/` | 浏览器工作台（零运行时依赖） | 只用 `--dsw-*` 令牌；不引外部字体/CDN |
| `roles/` | 8 个角色的 prompt | 改后必须跑 `npm run check:roles` |
| `scripts/` | 构建、产物校验、角色策略同步、测试基线比对 | 见下节 |
| `test/` | 单测与集成测试（`node:test` 风格自研 harness） | 见「测试与基线」 |

## 4. 构建与校验

```bash
npm run build        # esbuild → lib/client.js（minified，CJS + ModuleLoader 包装 + 内嵌 CSS）
npm run build:debug  # 不压缩，便于定位
npm run verify       # 产物契约：shared external、无 Node 内建、无第二份 React、关键注册与文案
npm run check:roles  # 角色策略事实源与 roles/*.prompt.md 是否同步
```

产物契约是硬门槛：`verify` 失败一律视为破坏性改动，不要改校验规则来「通过」。

## 5. 测试与基线

```bash
npm test                                     # 全量
node test/run.mjs --filter "成书阅读"        # 按名称过滤
node test/run.mjs --reporter json --json-out .tmp-tests.json
```

本项目用**基线 + 迁移**约束测试语义：

- `test/baseline.json` 记录受保护用例的「完整名称 + 用例体哈希」。
- 如果确实需要修改某个受保护用例，必须在 `test/test-migrations.json` 增加一条迁移：
  `oldFullName` / `newFullName` / `oldBodyHash` / `newBodyHash` / `reason`（≥15 字，说明为什么不是掩盖回归）。
- 比对命令：

```bash
node scripts/check-test-parity.mjs \
  --baseline test/baseline.json \
  --current .tmp-tests.json \
  --migrations test/test-migrations.json
```

**禁止**为了变绿而删断言、放宽阈值、跳过用例或改基线；这类改动会在评审里被直接退回。

少数用例依赖本机可选安装的 story CLI。未安装时它们**不跳过、不减少用例数**，而是切换为校验
「降级契约」：能力探测必须给出原因、`cli.run` 必须抛 `STORY_CLI_NOT_FOUND`、判定链必须
fail-closed（`verdict` 非 `pass` 且列出不可用步骤）。因此在没有 story CLI 的机器与 CI 上同样全绿。

## 6. 代码与文档约定

- 语言：代码注释、文档、界面文案用**简体中文**；标识符、命令、协议名用英文。
- 安全不变量（任何 PR 都不得破坏）：
  1. 唯一真相源是 story 项目文件，记忆层只做索引；
  2. 模型不能自我放行——`ack` 只认作者通道；
  3. 所有路径先做真实路径解析与越界检查，再读写；
  4. 所有写入原子化并带版本/CAS，冲突不静默覆盖；
  5. 浏览器不碰 `fs`，一切数据经 `/inkwell --ui` 信封通道。
- 不新增运行时 npm 依赖；确需新增时先开 Issue 说明理由与替代方案。
- 第三方代码：字节级拷贝必须同时在 `licenses` 清单与 `lib/gates/vendor/NOTICE.md` 标注来源、路径、许可。

## 7. 提交与 PR

1. 从 `main` 开分支：`feat/xxx`、`fix/xxx`、`docs/xxx`。
2. 提交信息用祈使句，首行 ≤ 72 字符，正文写「为什么」而不是「改了什么」。
3. PR 描述请包含：动机、行为变化、**验证命令与结果**、风险与回滚方式。
4. 提交前本地至少跑：`npm run build && npm run verify && npm test && npm run check:roles`。
5. 涉及界面的改动请附截图；涉及判定的改动请附「改前 / 改后」的判定输出对比。

## 8. 报告问题

- 功能缺陷请提供：宿主版本、Node 版本、复现步骤、`/inkwell-doctor` 输出、相关审计片段（**请先脱敏**：删掉书名以外的个人信息、绝对路径、API Key）。
- **不要**在公开 Issue 里粘贴 API Key、完整书稿正文或 `.inkwell/` 下的私密数据。
- 安全漏洞请走私下渠道：见 [SECURITY.md](SECURITY.md)。

## 9. 许可

提交即表示你同意以 [MIT](LICENSE) 许可授权你的贡献。
