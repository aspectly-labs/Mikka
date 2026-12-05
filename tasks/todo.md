# 前端综合治理接手计划（2026-12-05）

来源：mikka-hosted-ui#952 的 Devin 接手记录与总议题 #945。Alex 最新决定：本轮使用 sbx cloud 虚拟机开发，不在本机做重型编译/浏览器/DB 验收。

## 计划

- [ ] 恢复并核对 9 个接手 PR 的远端分支、依赖顺序、现有证据与最新状态。
- [ ] 在 sbx cloud Linux 建立 public + hosted 配对开发环境；不改写无关文件，不覆盖他人 checkpoint。
- [ ] 公共仓库：完成 #3926/#3933/#3931 的 PG17 与源码回归，修复失败并推送 checkpoint。
- [ ] Hosted：完成 #1330/#1331 的配对编译、Web/Electron 行为验收与视觉审查前置检查。
- [ ] 双入口验收通过后处理 #1329 的旧入口移除与合并顺序。
- [ ] 接手推进治理草稿 #1325/#1312/#1313，以及被阻塞的 #1326/#1225/#3929。
- [ ] 执行 exact 本地验证、独立 review、更新 PR 证据并按 Mergify 流程合并/监控。

## 验收红线

- 不把 CI 绿或静态计数当生产验收；运行证据必须绑定确切 SHA。
- 不用真实付费模型；只 mock LiteLLM 边界。
- 不直接 push main、不 force push、不 squash/rebase、不用 merge 按钮；Ready 后只通过 `@Mergifyio queue`。
- 每个 PR 一个变化，不做 batch/integration PR。
