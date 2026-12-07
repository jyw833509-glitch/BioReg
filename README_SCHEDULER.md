# Scheduler & Cloud Automation

统一入口：`npm run sync -- all`。复用现有八个来源 Adapter，默认 incremental，逐来源顺序执行。不会绕过官网访问限制。

## 运行命令

```sh
npm run sync:prepare
npm run sync -- all --mode incremental --trigger manual
npm run sync -- cde --mode incremental --trigger manual
npm run sync -- all --mode incremental --due --trigger scheduled
npm run sync -- pmda --mode initial --dry-run
npm run sync -- ema,fda --focus-only --capture-documents --limit 40 --trigger manual
npx tsx scripts/reassess-changes.ts
```

`sync:prepare` 执行迁移并幂等初始化八个 Source，不导入 Mock。生产迁移前须完成加密备份、隔离恢复验证与 CI。Initial 只允许显式手动运行；scheduled + initial 会拒绝。Dry-run 不写数据库、不创建任务/SyncLog、不更新时间，预览摘要仅保存本地文件。

limit 手动默认 8，允许 1–100；计划任务使用 40。start-date 只接受完整日期。重点范围限 EMA/FDA 中按标题规则识别的抗体、生物类似药及相关 CMC 文件，不代表全部生物药法规。

## 频率配置

默认值集中在 `src/server/scheduler/config.ts`。Source.sync_frequency（小时）用于显式 `--due` 调用的来源到期判断，不代表 GitHub 实际执行间隔；每周全来源任务按工作流运行，重点文件按下述独立到期时间轮转。

| FDA | EMA | NMPA | CDE | ICH | PMDA | USP | EDQM |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 12h | 12h | 12h | 12h | 24h | 24h | 168h | 168h |

既有 Regulatory Sync 工作流每周一 01:17 UTC 轮转全部来源，其他时间每 6 小时唤醒 EMA/FDA 重点队列。重点正文成功核查后 24 小时到期，失败后 6 小时可重试；超过 72 小时或尚无成功正文基线的文件在首页标出。队列按最近成功时间优先，受每次 limit 约束。重点任务不推进全来源轮转的检查时间或游标，不抹去先前来源异常。

GitHub schedule 只在默认分支运行，可能延迟；公开仓库长期无活动时可能停用计划任务。它不是精确时钟 SLA。[GitHub 官方说明](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule)

## GitHub 配置

目标仓库：https://github.com/jyw833509-glitch/BioReg 。配置文件 `.github/workflows/regulatory-sync.yml` 同时支持 schedule 和 workflow_dispatch，下拉选择 all 或单源、incremental/initial、dry-run。

1. 创建长期运行的云端 PostgreSQL，使用 TLS。Scheduler 的 DIRECT_URL 必须为直连或 session pooling；不能使用 transaction pooling，因为重复任务保护需要固定 PostgreSQL 会话。
2. 在仓库 Settings → Secrets and variables → Actions → Secrets 设置 **DIRECT_URL**。不要提交 .env.local，不要在聊天中粘贴凭据。
3. 将 Next.js 网页部署到支持 Node.js 24 的托管环境（或容器），配置指向**同一个数据库**的 DATABASE_URL（Netlify 使用 Supabase Transaction Pooler 6543），设置 NODE_ENV=production。安装/构建使用 npm ci / npm run build，启动 npm start。
4. 先手动运行 Regulatory Sync，检查逐源摘要与数据库数据。只有代码验证工作流通过，不代表真实法规已在云端运行。
5. 在仓库 Variables 设置 **REGULATORY_SYNC_ENABLED=true** 开启计划任务。未设置时计划任务跳过，手动执行仍可用。

现有生产架构使用 GitHub Actions → Supabase → Netlify。计划任务是否实际运行，以 Actions、SyncJob 和文件核查时间为准；工作流绿色不代表所有来源完整成功。

## 变化证据与官方历史

首次收录、资料补齐、采集差异、已核实官方修订分别展示。首次取得正文或日期不产生高优先级修订。确认修订需要同一官方文件系列的前后完整可提取 PDF、文件哈希、相同解析范围，以及新文件载明的替代关系；输出文字差异及物理 PDF 页码，不自动判断用户必须调整工艺或申报。

EMA 官方历史文件复用不可变 RegulationVersion 保存为 `archive:` 版本；重复同步按文件哈希去重。历史补存不产生今日 ChangeEvent，不覆盖当前法规事实。扫描件、解析不完整、缺少官方替代证据时保留限制，不声称取得全文或确认修订。

`reassess-changes.ts` 仅追加 ChangeAssessment，保留原始事件与版本；页面、通知、汇总、报告及 AI 上下文读取复核结果。历史汇总仅在读取时投影，不覆写保存的数据。官方历史对比与系统记录版本分开展示。

## 健康与结果

Source.last_status 保存健康状态；last_sync_at 为最近尝试开始时间，last_success_at / last_failure_at 为最近成功/失败完成时间。

- HEALTHY：最近有界同步成功。
- DEGRADED：部分失败或访问验证/拒绝；即使某次全部请求被验证阻挡，也按运行环境限制标记 DEGRADED。
- UNAVAILABLE：当前核心链路全部失败，如持续网络连接失败或解析无法工作；error_kind 区分 Runtime Source Limitation、Connector Error、Database Error。
- DISABLED：配置关闭，不进行采集。

SyncLog 的 SUCCESS/PARTIAL_SUCCESS/FAILED 是**执行结果**，不是 Connector 健康标签。失败不会删除历史。恢复后直接再次调用原入口，成功将自动更新 Health。

全局 SyncJob 保存 Job ID、触发方式、模式、开始/结束、状态及逐源摘要。摘要包括 Duration、Found/New/Updated/Failed、Health、Error kind、脱敏错误。Dashboard 显示 Last Global Sync、健康汇总与最新结果；Agencies 显示健康、最近尝试/成功/失败、记录数。

CLI 退出码：0=SUCCESS/SKIPPED，2=PARTIAL_SUCCESS，1=FAILED/配置错误。GitHub 对 2 输出 warning 和摘要并保留成功源结果，只有 1 导致失败。不能因允许 degraded 就把所有来源均失败改成成功。

## 锁、失败与保留策略

GitHub concurrency 使用同一 group 且 cancel-in-progress=false。另有数据库全局 Scheduler 锁及逐源会话锁；旧兼容入口也受逐源锁保护。锁在 finally 释放，进程终止后由 PostgreSQL 释放。下一次任务会将遗留 RUNNING 任务和未完成日志标记为中断，然后重试。

每次请求前后确认锁连接仍存在，写入前再次确认。HTTP 超时 20 秒，临时错误最多两次指数退避；202/403/412/429、verification、CAPTCHA、access denied 不高频重试。现有工作流包含同步、翻译和字段核验，最长 120 分钟；超时属于运行失败，下一轮会恢复锁/日志状态。

当前不自动删除数据库日志。建议今后归档后保留 SyncLog/SyncJob 90 天，长期保留按日汇总；不删除 Regulation/Version。Actions 摘要 artifact 保留 30 天。未来清理需独立审核及备份，不在 Phase 5 默认运行。

## 验证

`npm test`、`npm run lint`、`npm run typecheck`、`npm run build`、`npm run test:smoke`。`test:sources:web` 需要已启动的正式应用及真实同步记录。

`.github/workflows/ci.yml` 使用一次性的 PostgreSQL service 验证代码，不连接生产数据库、不访问监管官网；测试数据库不属于法规云端持久化方案。

`check:sources` 保留为严格健康诊断：可能因 DEGRADED/数据缺失返回 FAIL，但不再作为 Phase 4 新标准的阻断门槛。

本文件涵盖现有调度及本次证据核查扩展。官方 PDF 对比仅适用于实际取得两个完整可提取版本、并核实官方替代关系的文件；不等于已完成语义法规影响评估，也不保证所有来源或所有文件均已建立正文基线。
