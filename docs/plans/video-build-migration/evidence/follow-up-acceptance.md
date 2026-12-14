# 审批、配音与 storyboard 修复复验

本轮针对 [迁移计划](../plan.md) 中复查发现的三个问题。修复在 `6feb192` 上的工作树验证，使用临时项目、真实 CLI、FFmpeg、Remotion 和本地配音顾问 stub。

| 项目 | 修复前 | 修复后 |
| --- | --- | --- |
| 英文版审批 | 项目名加 `--lang en-US` 返回 2，直接传英文目录返回 0 | 缺审批时，两种 `make` 用法和独立 `resume` 均返回 2。补齐回执后，直接传目录的 dry-run 返回 0。竖版在调用缩写模型前校验。 |
| 配音改写 | `make` 的配音阶段自动改写 `article.md` | `video voice-cast` 生成建议。显式 `--apply` 才写入，正文已修改时拒绝旧建议。正文和备份保持原文件权限，随后构建保持正文内容。两次顾问请求都来自准备阶段并由本地 stub 处理。 |
| Storyboard 人工时长 | 旧项目将第一场从 8 秒改为 12 秒，恢复后覆盖文件和时间线仍为 8 秒 | 旧项目复测保留 12 秒，最终音轨和视频轨均为 17 秒。新项目用例还验证了人工动画、第二场字幕边界和成片时长。 |

```bash
pnpm run build
node scripts/migration/verify.mjs localized-approval voice-cast-approval overrides-survive --repo .
node scripts/migration/verify.mjs all --repo .
```

相关测试套件通过 628 项，完整离线 CLI 验证通过 18 个场景。最后一次构建后，三项真实 CLI 用例和 48 项定向测试分别复跑通过。验收没有使用付费服务或发布平台。本轮覆盖的是这三个问题，整份迁移计划的生产项目验收仍需单独核对。
