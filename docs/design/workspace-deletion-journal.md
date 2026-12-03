# 工作区删除的持久记录

本文面向实现和审查 #3439 的后端维护者，定义应用数据库中
`workspace_deletion_jobs` 的存储合同。第一份扩展只建立表、约束和工作区清理时的
保留规则。`deleteWorkspaceData` 尚未创建或恢复这些任务；双库删除的自动恢复由
#3439 后续行为 PR 接入并验收。

## 原始授权和作用域

`id` 标识一次删除请求，`workspaceId` 是唯一目标，`requestedBy` 是发起人的内部
用户 ID。记录不保存邮箱、工作区名称、HTTP session、令牌、供应商错误正文或凭据。
`authorizationVersion = 1` 表示写入方完成以下准入检查：fresh session、活跃 admin、
enterprise 约束、team 类型、确认名称和无活跃订阅。`authorizedAt` 是这次检查的时刻，
`requestedAt` 是受权请求入库的时刻。

这些列是受信业务代码留下的证据，**填写字段本身不授予删除权限**。读取者也不能把
某个历史 `workspace_deletions` 行转换成请求；迁移不扫描或回填历史 tombstone。
后台任务不保存和继承 HTTP session，不能因为请求人同时属于另一个工作区而扩大目标。

`teamIds` 和 `projectIds` 在准备完成时冻结，均为一维、无 NULL 元素的 UUID 数组。
NULL 表示尚未准备，空数组表示范围内没有该类对象。后续执行器必须先在目标工作区的
关系锁下验证每个 ID 的归属，执行时同时限定 `workspaceId`；空数组使用空集合语义，
不得转换为省略 WHERE、跨工作区查询或重新枚举全库。表不使用指向工作区、请求人、
团队或项目的级联外键，因此源对象删除后仍可读取恢复依据。

## 阶段与提交边界

约束验证每个阶段必须具有的时间戳、冻结范围和结果形状：

| 阶段 | 含义 | 持久结果 |
| --- | --- | --- |
| `requested` | 准入记录已保存，尚未开始不可逆清理；执行前仍需核对权限 | 无冻结范围，计数为空 |
| `prepared` | 恢复依据和范围已冻结，进入不可逆清理边界 | `preparedAt`、两个冻结数组；计数为空 |
| `main_deleted` | 应用数据库删除已提交 | 在同一 APP 事务写入 `mainDeletedAt` 和 `bots / threads / tasks` 三个计数 |
| `workspace_deleted` | 工作区数据库删除已提交 | `workspaceDeletedAt`，再加入 `projects / teams / invitations / members` 四个计数 |
| `completed` | 两个库与现有清理回执的交接均已确认 | 七个计数、`completedAt`、有限的回执保留期限 |
| `cancelled` | 尚未准备的请求取消，不开始破坏性步骤 | `cancelledAt`，没有冻结范围和删除结果 |

`prepared` 之后不能取消、抹掉已完成阶段或重新借用旧 session 授权。恢复只完成原请求的
范围。CHECK 校验行的形状和时间顺序；它不验证跨库事实，也不替代后续执行器的物理
session lock、失锁检测、条件更新和单调阶段转换。请求身份、授权字段和已冻结范围在
执行器中不可修改。WS 提交成功但 APP 阶段回写前退出时，恢复必须重新核对同一目标的
提交事实并幂等补记。

**工作区持久写入屏障属于后续行为 PR。** 外层 WS 事务的行锁会在失败后释放，不能充当
跨重启屏障。没有实际屏障、已接入的执行器和双库故障验收，不能把本表或 `prepared`
字段宣称为已完成的可恢复删除。

`deletedCounts` 只接受上述七个键及非负整数 JSON 数字；缺少本阶段必需的键、JSON null、
字符串、负数、小数和额外字段均被拒绝。`main_deleted` 不能提前声称具有 WS 计数。
不持久化 `nextWorkspaceId`，后续状态读取仍按调用者的新鲜权限计算工作区选择。

## 调度与生命周期

同一工作区最多有一条未取消记录。完成记录在保留期内也占用这个幂等范围，避免重试
变成另一次删除。非终态有有限的 `nextAttemptAt`，没有 `retentionUntil`；due 索引只
包含非终态。后续执行器复用既有 `account-deletions` 通道、提交后唤醒和 reconcile，
不增加定时器或轮询。

终态回执只为原请求状态、结果和重复请求保留最小身份及七个计数。进入 `completed`
或 `cancelled` 必须清除 `nextAttemptAt`，写入有限的 `retentionUntil`；期限从终态
起算，最多 90 天。这是执行回执的上限，不改变审计的90天宽限或更长保留期。非终态不能过期，终态期限不能是
无穷值。独立 retention 索引为终态清理提供有界入口。

启用写入方的行为 PR 必须同时接入终态生命周期：到期后通过原有删除任务通道清除
该回执的身份、冻结 ID 和结果记录，不能无限保留；仍在处理的任务不得清除。必要的
审计证据继续由原审计账本及其保留/hold 规则负责，不能为了清 journal 修改审计策略。
这份扩展不主动删除任何记录，也不接入任务调度。

`lib/workspace-rows.ts` 的动态清理按 `workspaceId / workspace_id` 发现业务表，
`KEPT_WITH_WORKSPACE` 必须保留本表，否则 APP 清理会删掉自己的恢复依据。这个例外
同时保护工作区删除和复用同一清理器的账号删除；它不改变账号删除的授权和 guard。

## 发布与回滚

本行为 PR 的默认部署形态是 **consumer/floor 先行**：迁移、恢复器、既有
`account-deletions` 与 `reconcile` 通道、写入 fence 和终态清理都会生效，但
`deleteWorkspaceData` 的生产者默认关闭并继续执行合并前的直接删除路径。唯一激活点是既有
PostHog release flag `mikka-workspace-deletion-journal`；不新增第二套调度、配置或 flag
系统。flag 只决定是否创建新 journal，不决定是否消费：任何已经存在的非终态 journal
都会在 flag 关闭时继续由恢复器完成，因此可以单独验证 consumer 的代码行为。
这不证明该构建已经部署为正式回滚地板，也不证明发布器强制执行删除 journal 的最低
consumer 版本；这两项需要发布所有者的不可变制品及部署门禁证据，缺失时标为未验。

推荐顺序：

1. 部署本 PR 时保持 flag 关闭。验证 service/action、cron、reconcile、split 与 shared
   PostgreSQL 17 后，由发布所有者登记并验证该不可变构建作为最低回滚地板。
2. owner 在 PostHog 中显式把 `mikka-workspace-deletion-journal` 打开为**全局 boolean true**，
   不按人/百分比灰度。这是操作纪律，不是完整性前提：per-user 求值和最长 5 分钟缓存仍可能
   在切换窗口形成 mixed producers。安全性不依赖消灭该窗口——legacy 先提交时 prepare 在
   freeze lock 下重新核验 workspace authority，stale journal 取消而不伪造空 scope/zero receipt；
   journal 先 prepare 时 INSERT/UPDATE/DELETE fence 会让 legacy/direct writer 失败关闭。
   激活后的新删除请求先写 `requested` journal，再进入同一恢复路径。
3. 一旦环境可能已有非终态 journal，不得回滚到不包含本恢复器的构建。旧二进制不会仅因
   未知 journal 行崩溃或主动扩大删除；在保留规则存在时它只是忽略这些行，但也无法完成
   journal。已提交的写入 barrier 同时拦 INSERT/UPDATE/DELETE，会让旧二进制在 frozen scope
   上失败关闭；只有持有匹配 job 的物理后端清理能力的事务能执行内部拆除。紧急回滚必须先关闭 flag、
   让非终态 journal drain 到终态；若必须应急回退，随后只能向前修复/重新升级到含
   consumer 的构建，由 resumer 接管未完成行。
4. 代码回滚不撤销任何已执行迁移。100% 激活并稳定后，按 `lib/feature-flags.ts` 的
   release-flag 生命周期删除 flag、legacy direct-delete 分支和本条目，而不是长期保留双路径。

## 验证范围

`tests/workspace-admin.db.test.ts` 使用真实 PostgreSQL 检查约束、历史 tombstone 无回填，
并在真实 `deleteWorkspaceData` 路径中证明目标与其他工作区的 journal 均完整保留。
这些手工写入的 schema fixture 不代表生产入口已创建任务。

迁移还需通过空库完整重放及完整前版 schema 的升级验证。后续行为 PR 负责真实 action
准入、双库崩溃恢复、丢 wake、重复执行和失锁验收；既有
[审计投递与删除边界](audit-delivery-deletion.md) 继续适用。
