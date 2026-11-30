# 工作区删除写入屏障矩阵

本文面向 #3439 的审查者，逐类列出 workspace-keyed 表与关键 keyless 子表在
`prepared` 屏障建立后的写入口和允许/拒绝判定。屏障由 `20261130144744`
（APP/共享）与 `20261130144745`（Workspace/共享）安装。普通租户表在
INSERT/UPDATE/DELETE 前执行 `mikka_account_guard_workspace_write()`；DELETE 也设防，
因为回滚/legacy writer 不得绕过 journal 提前消费 frozen scope。只有当前物理后端持有
对应 `mikka-workspace-deletion-job:` advisory lock 的 journal consumer 能执行内部拆除。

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
| 账户托管（既有） | `byos_connections`、`byos_bindings`、`byos_secret_artifacts`、`byos_enrollment_transfers`、`byos_oauth_attempts` | BYOS 清理 grant | 沿用既有 companion-lock 形状，新 migration 不改变 |
| 计费证据（保留） | `hosted_card_claims`、`hosted_usage` | 既有保留清单 | 豁免，与 #3444 保留语义一致 |
| 只追加事件 | `resource_access_events`、`improvement_team_skill_metadata`、`improvement_team_skill_reviews` | 事件追加 | INSERT 允许、UPDATE 拒绝（另有既有 immutable 触发器） |

## 已入账但尚未关闭的分类缺口

- `billing_entitlement_outbox`（APP）：Webhook 证据行的 INSERT 与 `deliveredAt` 回写
  属于持久证据，但现行动态删除清单会删除该表。屏障不丢行（投递写被拒即持久 pending
  的前提）。保留/投递分类需要与 billing 所有者单独确认，本 PR 不擅自扩大保留范围，
  在 PR 验收中列为 Unverified。
- 逐表 inventory 以迁移后的实际库为准：`information_schema.columns` 中
  `workspaceId`/`workspace_id` 非空且不在上表豁免清单的每张 BASE TABLE 都由动态
  DO 块安装 INSERT/UPDATE/DELETE guard；审查时可用同一查询重放核对，不依赖静态清单过期。

## 部署形状

split 部署中 APP 库没有 `account_deletion_workspace_guards`，屏障以本库的活跃
journal（`prepared/main_deleted/workspace_deleted`）为 fence；WS 库没有 journal，
屏障以 barrier 行本身为 fence。共享部署两者一致。任一形状都不做跨库查询。
