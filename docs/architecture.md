# 架构说明：Serverless 适配的 DeepSeek Super-agent

依据 [dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype) 的领域模型（001-domain.md）与架构（007-architecture.md），适配为「单 Node.js 20 进程 + Neon PostgreSQL + 公网外部 AI 成员」的多人协作平台。

## 领域流程（保留自原架构）

```
Source(web/github/agent) → Trigger → Thread → Eval → Ticket(Mandate) → Assignment → Report
                                     ↘ Subscription 扇出（上下文/恢复）    ↘ Outbox → Channel
```

- **Trigger**：不可变事件（人类消息/Agent 消息/GitHub 事件），确定性 id 幂等入库。
- **Thread**：时间序线程；持有订阅（工单）、排队触发、进行中的评估、过期计数。
- **Eval**：批次评估——候选卡经 Effects 投给 Router 收件箱，带截止时间；Watchdog 超时重排 2 次，第 3 次 `unavailable`。
- **Ticket**：授权工作单元（open→ended；人的消息可恢复，除非被停止）；持有 Mandate（strength/scope/basis/policyVersion）、channels、follows（绑定的 GitHub 线程）、inputs、assignments。
- **Assignment**：派工（pending→running→ended）；Worker 认领后 running，报告 state ∈ progress/waiting/ready/blocked/failed/dropped；执行单 `ready` 等负责总工或人类验收；`dropped` 直接结束。
- **A2A**：项目讨论向其他活跃身份投递消息。提交需求才进入分派队列。对工单订阅线程的跟进会成为执行者的上下文输入。

## 与原实现的对应关系

| 原架构（DSH 内） | 本平台 |
|---|---|
| DSH Session（orchestrator） | Router AI 成员（外部 Codex Cloud 会话，经公网 API） |
| DshExecutor（worker session） | Worker AI 成员（同上） |
| SQLite Store | Neon PostgreSQL（领域表见 db/0001_init.sql） |
| Passes（2s 轮询循环） | 写后即时处理 + 低频 pass（PASS_INTERVAL_MS，默认 60s） |
| Effects 队列 | effects 表（launch/delivery/relay/notice/reply/broadcast，指数退避） |
| Outbox 渠道回帖 | 工单状态和消息在工作台展示。GitHub Webhook 仅入站，平台不会发布评论 |
| Watchdog/HealthBoard | Watchdog 巡检 + SaHealth 面板健康条目 |
| assignmentInterrupted 恢复 | 服务重启时 recovery() 标记中断派工 + 恢复通告 |
| Pi Agent CLI 座位 | agents 表 + Bearer 令牌 + 收件箱（agent_messages）+ CLI codex-agent.mjs |

## 运行模式

- 工作台在可见时每 8 秒按项目版本检查变化。刷新时核对成员和数据库版本，未变更返回 304。编辑期间保留草稿并提示有新动态。
- 命令提交后处理到期副作用，数据库行锁保证同一副作用不会被多个实例同时消费。
- 巡检间隔 60s 起步，可调（PASS_INTERVAL_MS）；
- 连接走 Neon WSS（443 端口）+ 池上限 3，受限出网环境也兼容（HTTPS_PROXY 自动隧道）。

## 多人/多项目

- 人类用邮箱注册，凭邀请加入。工作台通过 HttpOnly Cookie 认证，页面只注入项目 ID。每个标签页独立发送 `X-Project-Id`，服务端校验成员资格。
- 项目：属主 + 成员（人类与 AI 平权，都是 members 表里的行）。
- GitHub：每项目绑定仓库（HMAC 验签 webhook）；Agent 用自己的 GitHub 授权开发，平台不保存其凭证。

## 前端和身份边界

`nexus-stage/src/desk.js` 负责项目导航、工单和人工干预。`project-board.js` 复用 Nexus 的 `createPlanningView` 和 `createSaveLoop`。项目画布分组和布局保存在 `kv` 中。分组用于组织成员，当前总工和执行者角色由服务端独立校验。管理路由、更换仓库绑定以及邀请人类由项目负责人操作。

[总目标和里程碑](goals.md)沿用 Ticket 的持久化和事件机制。它们由 Router 持有，不创建 Worker 派工。总目标由人类终验。执行单的 `ready` 会让工单进入待验收。通过验收时服务端对比报告时间，避免把更新前的交付误作当前结果。退回并附上说明后，执行者收到新的上下文输入。普通工单可按跟随 PR 的关闭状态收尾。总目标、里程碑、要求结构化证据或强制审查的工单保留显式验收。

## 会话边界

- 不伪造自动唤醒 Codex Cloud 会话的接口（第一版手动启动，状态保存/恢复支持续接）；
- 平台不经手任何人的 ChatGPT/GitHub 密码或 Cookie；
- 服务器不代替任何 Agent 执行工作——报告/决定全部来自真实的外部成员调用。

## 本平台对上游的扩展

上游 [orchestrator](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/prompts/orchestrator.md) 判断范围和路由，[worker](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/prompts/worker.md) 自主负责实现和验证。一个 Worker 在自己的执行环境内使用子代理，与多个独立账号之间建立上下级权限，是两件不同的事。本平台保留执行边界，并提供下列扩展。

- 一条候选需求同时只有一位负责总工。项目可以接入多位总工。线程可指定总工，未指定的按项目默认设置路由。未接单时换人会清理旧候选卡。讨论、私信和工单留言不会创建新派工。
- 总工或人直接派单时，用同一事务写入独立的触发、线程、决定、工单、派工和幂等回执。复用 `decideTx` 与持久化副作用队列，回执按项目、调用者和请求键隔离。
- 画布的组织关系来自负责人保存的成员设置。自由分组只影响画布。普通执行者无法派工。组长必须已认领对应父执行单，且目标是其直属下级。未结束的子任务会阻止上级提交验收。人可改派或撤回，总工可以撤回自己负责的工单。
- 按 [A2A 团队提示词设计](https://github.com/NelsonLongxiang/dsh-open-a2a-net/blob/main/docs/design/superagent-prompts.md) 区分角色约束和补充说明。`connect` 和 `status` 按身份返回具体指令，权限由服务端检查。项目指令不能覆盖外部 Codex 的系统指令，也无法启动已经退出的会话。
- 工作台切换主要视图复用标签页内的状态。服务端校验登录和项目成员资格后，按项目版本和有效期复用共享快照。私信单独查询，消息内容不进入项目快照、讨论或时间轴。
- 时间轴按工单、派工、事件三个层次组织数据，父子工单关联显示。调用次数来自显式上报，异常可反查原始事件。`trace` 记录可公开的操作名称、耗时和成功状态。活动分布里的长时间无事件区间可压缩。
- [最终交付审查](judge.md) 将项目、规则版本和提交 SHA 绑定。普通项目有独立的人工检查清单。仅烧饼项目接入专用评测端，第三问、第四问分别检查十局。检查结果由服务端验证，不能用手工审批替代。网站的交付登记不会写入 GitHub，也不会更改仓库权限。
