# 墨井记忆层结构（目录级）

```
墨井/
├── memory/
│   ├── ap/                        # L0 用户层（跨书）
│   │   ├── global/
│   │   │   ├── AP001.md           # frontmatter: id/scope/kind/assertion/quote/source/importance/status
│   │   │   └── ...
│   │   ├── genre/<题材>/
│   │   └── workflow/<流程>/
│   ├── book/<书名>/
│   │   ├── index.json             # L1 索引投影（由 story 项目生成，可重建）
│   │   ├── views/
│   │   │   ├── world-fact.json    # 视图 1：世界事实
│   │   │   ├── character-belief.json  # 视图 2：角色信念
│   │   │   ├── narrative-progress.json# 视图 3：叙事进展（写手可见但不可当真相）
│   │   │   └── hypothetical.json  # 视图 4：假想续写（写手不可见）
│   │   └── lessons/               # L3 本书工艺层
│   ├── session/<会话>/
│   │   ├── working-set.json       # L2 当前工作集（指针为主，体积小）
│   │   └── snapshots/             # 压缩前快照
│   └── lessons/                   # L3 全局工艺层
│       └── L0001.md
├── ledger/
│   └── mirror/                    # oh 格式派生镜像（只读消费）
│       └── _tracking-state.json
├── audit/
│   ├── gates.log                  # 门禁判定审计（放行/阻断/理由）
│   └── decisions.log              # 拍板与采纳记录
└── schema/                        # 本方案附件
```

## 体积预算（建议）

| 项 | 预算 | 超限动作 |
|---|---|---|
| L0 全量（所有 scope） | ≤ 8 KB | 整理合并；常驻块只取 top 摘要 |
| 单书 L1 索引 | ≤ 512 KB | 索引只存指针与摘要，不存正文 |
| 单书 L3 lessons | ≤ 64 KB | 归档停用项 |
| 单会话 working-set | ≤ 32 KB | 只留指针 |
| 首轮常驻块 | ≤ 1.5 KB | 裁剪 |
| 每轮触发块 | ≤ 2 KB / top-4 | 裁剪 |
| 单章任务包 | ≤ 12 000 tokens | 降档：先砍前文摘录 → 再砍伏笔节选 → 再砍记忆命中 |
