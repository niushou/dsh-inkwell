# 账本映射：story 项目（真相源）↔ oh-story 追踪（派生镜像）

> 方向：**单向 story → oh**。oh 的 tracking_commit.js 不再写主数据。
> 详见方案 `3.2.3 冲突 1。

## 字段级映射

| oh-story 追踪字段 | story 对应物 | 方向 | 备注 |
|---|---|---|---|
| context.position.volume | story.md volumes / chapter frontmatter | story→oh | |
| context.position.story_time / scene | chapter frontmatter date/time/location | story→oh | |
| context.long_term_constraints | story.md 硬约束节 / continuity/rules.md | story→oh | story 为权威 |
| context.continuity_risks | story continuity 的 findings + continuity/exemptions.md | story→oh（派生） | **不存储**，每次重算 |
| context.active_character_names | characters/* + story timeline 的角色出现 | story→oh（派生） | 上限 20 |
| context.recent_chapters | chapter frontmatter summary | story→oh | 近 3 章 |
| context.next_chapter_commitments | 下一章 frontmatter hook + 该章 planted 的 promise/clue | story→oh（派生） | |
| character_snapshots.* | characters/{id}.md + story knowledge + story continuity durable state | story→oh | |
| foreshadow[] | continuity/promises/*.md + continuity/clues/*.md | story→oh | red-herring 由 --red-herring 标记 |
| timeline_events[] | plot/timeline.md + story knowledge（character vs reader） | story→oh | reveal_status 与 reader_knowledge 需人工/模型确认后写入 story |
| delta.* | chapter frontmatter + story reindex | story→oh | |

## oh 独有、story 无对应 → 由墨井记忆层补位

| oh 字段 | 补位方案 |
|---|---|
| 作者记忆 AP/BP | **直接沿用 oh 的 author_memory_commit.js**（L0），不重写 |
| 7 角色 prompt | 转译为 7 条 agent preset + 7 份 contract（本方案 `6/`9.2） |
| 62 份题材包 | 沿用 oh 原包（skill 供给层） |
| 8 hook 事件 | 映射到 DSH pre/post-execute + keeper 动作（`9.4） |

## 反向同步（oh → story）**禁止**

任何 oh 脚本对真相源的直接写入都应被拒绝；oh 侧只允许：
- 读镜像；
- 跑只读检查（check-ai-patterns / check-degeneration / check-outline-contract）；
- 生成「建议」，由 keeper 决定是否落到 story。
