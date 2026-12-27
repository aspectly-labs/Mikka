# 首次引导（Onboarding）

- **Status:** 当前实现，内容与交互对齐 Capy 桌面端居中单栏分步引导（决定 [2026-11-15-1900](decisions/2026-11-15-1900-models-on-gateway-like-capy.md) 第 8 条；调研 [2026-11-15-capy-onboarding](https://github.com/aspectly-labs/mikka-hosted-ui/blob/main/docs/research/2026-11-15-capy-onboarding.md)）。官方构建使用独立居中单栏引导壳（`mikka-hosted-ui/features/onboarding/onboarding.tsx` 与 `inline-api-key-dialog.tsx`；决定 [2026-11-27-1409](https://github.com/aspectly-labs/mikka-hosted-ui/blob/main/docs/design/decisions/2026-11-27-1409-top-products-over-paid-blocks.md)）。
- **历史：** 2026-10-30 的对话式引导（Bot 一句句说、背景光、建第一个 Bot）见本文件在 `caa5145c` 及以前的版本；公开构建只保留无头入口。

## 1. 什么时候出现

- 第一次进入工作区时，以居中单栏全屏覆盖层出现；每人一次。打开 `/settings` 时不覆盖设置页。完成或「跳过引导」后在 `user_onboarding` 记一行。
- 引导走到哪一步、哪些做了或跳过，存在服务端 `user_onboarding_progress`。刷新、去设置页再回来、换一台设备，都从同一步接着走。
- 设置 › 偏好设置的「重新播放引导」清掉这两张表里这个人的记录并回到工作区重新展示引导。

## 2. 分步流程（最多 4 步，动态跳过不适用的步骤）

| 步 | 对应 Capy | 内容 | 保存 |
| --- | --- | --- | --- |
| 1 工作区 | Workspace + Profile | 你的名字与工作区名称（团队工作区包含带 `/w/` 前缀的工作区地址；个人工作区隐藏无意义的地址输入；无编辑权限时以只读展示） | `updateWorkspace`；名字走设置 › 账户的同一个保存 |
| 2 模型 | Subscription | Claude、ChatGPT / Codex 订阅行（桌面端探测本机已登录账号并标「已检测到」，行内完成 OAuth / 设备码授权）和 API Key 行（弹窗内直接添加 Anthropic、OpenAI、DeepSeek、Kimi 或自定义端点）；不设默认模型单选列表，底部说明不绑定也可用 Mikka 额度，模型进主界面输入框随时切换 | 行内订阅 / Key 保存，不阻塞继续 |
| 3 常用工具 | Recommended | 统一清单卡片，全部在引导内直接完成，不跳转设置页：GitHub（直连 OAuth）、这台设备（仅桌面端展示，直接调用本机 daemon 桥接）、常用一键应用（Gmail、Google 日历、Notion、Slack，当场登录）、Linear（直连 OAuth）；团队工作区末尾为可就地展开的「邀请成员」行（支持多邮箱输入与草稿暂存） | 各行自己的行内连接与保存；邀请走 `createWorkspaceInvitation` |
| 4 套餐 | Plan | 仅在未订阅、计费已配置且尚未连接自有订阅/API Key 时出现：居中标题、Mikka Pro 价格与特性、下方明确说明免费版包含能力，单主操作「订阅」去 Stripe，次操作「先用免费版」直接进入工作区；已订阅、未启用计费或已绑自有模型时自动跳过 | `startPlanCheckout` / `completeOnboarding` |

- 被邀请加入别人团队工作区的人自动跳过第 1 步，从第 2 步开始，进度条与「第 X 步，共 Y 步」按实际可见步数如实显示（Capy 的 invitee 路径）。
- 引导不建 Bot（Capy 不建 Captain）；最后一步完成后直接调用 `completeOnboarding()` 进入工作区，不加多余的「一切就绪」中转页。

## 3. 新建任务里的设置清单

- 新建任务的输入框下面，引导之后有一份设置清单（Capy 的 setup guide）：交第一件事、绑订阅或 Key、连这台电脑（只在桌面端）、连一个应用、邀请成员（只在团队工作区）。
- 每项的状态从已有的数据读出（有没有任务、订阅或 Key、电脑、应用、第二个成员或邀请），不另存。没做的项旁边有去设置的链接。
- 全部做完，或者这个人在这个工作区点了隐藏（`setup_checklist_dismissals`），清单就不再出现。若手动隐藏，设置 › 偏好设置的「显示清单」可恢复当前工作区里本人的清单。完成项从实际数据重新读取。

## 4. 没做的

- 桌面端探测本机已登录的 Claude Code / Codex（同 Capy：`claude auth status --json`、`codex login status`，桌面桥 `device.agentLogins`），订阅行写「已检测到：这台电脑的 Claude Code 已登录 Max」。只读登录方式和套餐名，不读凭据。
- 「只有我 / 我的团队」：没有改工作区类型的写入，第 1 步不问。
- 导入 Claude Code / Codex 历史：Mikka 还没有这个功能，推荐里不列。
- 新建任务里的「新建 Bot」入口：清单里不放，侧栏照旧可以新建。
