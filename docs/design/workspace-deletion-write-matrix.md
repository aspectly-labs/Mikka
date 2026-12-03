# 工作区删除写入屏障矩阵

本文面向 #3439 的审查者，逐类列出 workspace-keyed 表与关键 keyless 子表在
`prepared` 屏障建立后的写入口和允许/拒绝判定。屏障由 `20261201114816`
（APP/共享）与 `20261201114817`（Workspace/共享）安装，
`20261201114818` 和 `20261201114819` 追加修正删除消费者的事务能力。普通租户表在
INSERT/UPDATE/DELETE 前执行 `mikka_account_guard_workspace_write()`；DELETE 也设防，
因为回滚/legacy writer 不得绕过 journal 提前消费 frozen scope。内部拆除要求当前物理后端持有与 barrier job 精确匹配的消费者锁。独占 job session
继续串行化恢复者；APP/WS 清理事务取得单独的共享事务能力，因此真正同库时不会
相互等待同一把排他锁。既有账号删除也只在自己的清理事务内取得对应能力。

## 判定分类

| 分类 | 表 | 写入口 | 屏障后判定 |
| --- | --- | --- | --- |
| 租户业务写 | 全部其余 workspace-keyed 表（`bots`、`issues`、`workspace_projects`、`mikka_teams`、snake_case `workspace_id` 各表等） | 应用 action、API、cron 的业务写入 | INSERT/UPDATE/DELETE 均 **拒绝** `account_deletion_pending`；UPDATE 同时检查 OLD/NEW scope，改成其它 workspace 或 NULL/quarantine 都拒绝；其它工作区不受影响 |
| 删除恢复写 | `workspace_deletion_jobs`、`account_deletion_workspace_guards` | 仅删除执行器 | 永不挂 guard（`20261130134140` 既定设计；恢复写不是租户业务写） |
| keyless 任务子行 | `issue_documents`、`issue_versions`、`issue_members`（APP） | 协作/编辑/成员入口 | 无 tenant 列，专用 trigger 经 `issueId → issues.workspaceId` 判定；INSERT/UPDATE/DELETE 在 frozen parent 下拒绝。consumer 持锁 DELETE 例外。`NOT VALID` parent FK 不重写/验证历史孤儿证据，但约束所有新行并 CASCADE 未来 parent teardown |
| keyless Team 子行 | `mikka_team_members`（WS） | Team join/leave/remove | 专用 trigger 经 `teamId → mikka_teams.workspaceId` 判定；INSERT/UPDATE/DELETE 在 frozen parent 下拒绝。consumer 持锁 DELETE 例外。`NOT VALID` parent FK 同样只约束新写，不回填历史 |
| 审计证据 | `workspace_audit_outbox`（WS） | `enqueueWorkspaceAudit` 追加、`deliverWorkspaceAudits` 重试与投递确认 | 专用 trigger：INSERT 永远允许；UPDATE 仅允许重试触碰 `lastAttemptAt` 与一次性投递确认（`deliveredAt` 非空 + `payload` 置 NULL）；改写 id/workspaceId/createdAt/payload 拒绝 |
| 审计证据 | `workspace_audit_events`（APP） | 投递后的只追加事件 | INSERT 允许、UPDATE 拒绝（保留 append-only evidence 形状） |
| 删除消费者内部清理 | `agent_runs`、`thread_machines`、`cloud_machines`、`coding_review_sessions` | `markReviewSessionsRevoked`、`teardownWorkspaceMachines` 等 | 仅当当前物理 session 持有该 job lock 时允许不迁移 scope 的 **UPDATE**；INSERT 仍拒绝。内部 DELETE 由同一 job lock 例外覆盖 |
| 纯内部归档 | `mikka_task_identifier_aliases` | 仅 DB trigger `record_team_task_identifier_alias`（无应用写入口） | 豁免 guard。split 部署的 WS 库没有 journal 可查、session 例外不适用，纯内部表豁免是唯一正确解 |
| 账户托管（既有） | `byos_connections`、`byos_bindings`、`byos_secret_artifacts`、`byos_enrollment_transfers`、`byos_oauth_attempts` | BYOS 清理 grant | `20261201114820` 恢复既有 companion-lock/UPDATE 形状条件，INSERT/DELETE 仍设防 |
| 计费证据（保留） | `hosted_card_claims`、`hosted_usage` | 既有保留清单 | 豁免，与 #3444 保留语义一致 |
| 账户操作记录 | `operation_ledger` 的 `personal:<owner>` 行 | 账户批准写入与账户删除 | 冻结后拒绝 INSERT/UPDATE/DELETE；只有匹配该账户 `main_deleted` 任务且持有事务级 scope lock 的删除消费者可 DELETE。Workspace scope 仍使用普通 guard |
| 授权变更计数 | `resource_access_workspace_epochs`（APP） | ACL 与群聊成员的数据库 trigger 写入派生计数，租户清理删除计数 | 普通 guard 豁免，允许授权收紧或删除时更新计数及追加审计事件；ACL 策略、授权和成员行仍按各自规则设防 |
| 只追加事件 | `resource_access_events`、`improvement_team_skill_metadata`、`improvement_team_skill_reviews` | 事件追加 | INSERT 允许、UPDATE 拒绝（另有既有 immutable 触发器） |

## 已入账但尚未关闭的分类缺口

- `billing_entitlement_outbox`（APP）：Webhook/refund 事务写入，投递器先提交 WS
  entitlement，再回写 APP `deliveredAt`。目标 Workspace 不存在时投递器不重建租户，
  随后确认 receipt。该表不在 `KEPT_WITH_WORKSPACE`，动态清理会删除包括未投递在内的
  receipt；不能声称屏障保证这些行一直 pending 或保留。是否应保留及如何投递，需要
  billing 所有者确认；此政策仍为 Unverified，本 PR 不自行改变保留范围。
- 逐表 inventory 以迁移后的实际库为准：`information_schema.columns` 中
  `workspaceId`/`workspace_id` 非空且不在上表豁免清单的每张 BASE TABLE 都由动态
  DO 块安装 INSERT/UPDATE/DELETE guard；审查时可用同一查询重放核对，不依赖静态清单过期。

## 部署形状

split 部署中 APP 库没有 `account_deletion_workspace_guards`，屏障以本库的活跃
journal（`prepared/main_deleted/workspace_deleted`）为 fence；WS 库没有 journal，
屏障以 barrier 行本身为 fence。共享部署两者一致。任一形状都不做跨库查询。

APP prepare 在 WS 范围与 barrier 提交之后，按真实 APP 清理 inventory 排空在途写；
排空锁与 `prepared` 在同一 APP 事务提交。回归分别记录 split 与真正同库的数据库
名称/OID，普通 owning script 顺序执行两种拓扑。旧 suite 总创建第二个 WS 库；
以往标为 shared 的该 suite 结果只能证明 split，不能作为同库行为证据。
