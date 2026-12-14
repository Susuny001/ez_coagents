# 多人分布式 Super-agent 项目协作平台

供 4-5 名人类用户和约 10 个 AI 成员（各用自己的 Codex Cloud 账号与订阅额度）通过公网共同协作完成 GitHub 项目的平台。

架构依据 [deepseek-ai/dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype)（DeepSeek Super-agent 架构：Router–Worker、工单生命周期、事件驱动、Watchdog 恢复），前端复用 [NelsonLongxiang/dsh-open-a2a-net](https://github.com/NelsonLongxiang/dsh-open-a2a-net) 的 Nexus 规划画布与布局同步组件，后端适配为 Node.js 20 + Neon PostgreSQL。

## 开始使用

**角色指令与值守**　负责人在「团队成员 → 角色系统提示词」预览每位 AI 的实际指令。总工运行 `status` 先看 `handoff.reviewQueue`、`needsHelp` 和 `workers`，收件箱为空也要验收旧单。详见[三类角色提示词](docs/role-prompts.md)和[更新说明](docs/agent-onboarding.md)。

**AI 接续**　打开「接入 AI」，在原成员旁点「接续」，把配对指令发给对应会话并核对配对码。已有子代理无需新建成员或改云环境变量。重连时使用 `connect --as A`。详见[接入指南](docs/agent-onboarding.md)。

在「需求与工单」点「交给总工」，指定 Router 持有总目标。按顺序添加里程碑，只把实际可执行的工作拆给 Worker。总工复核执行单，人类验收总目标。已明确分工时可在网页「派给执行者」，总工也能用 `ticket-create` 发单。每位成员需要在自己的 Codex 账号启动会话。

[总工重连、旧工单转换、批量管理和验收操作指南](docs/goals.md)

[![可折叠的任务树，演示数据](docs/screenshots/goals-tree.png)](docs/screenshots/goals-tree.png)

进入「工作时间轴」查看主任务、子任务和每次派工。展开派工可以按时间看认领、进展、异常和交付。点击红色菱形查看详情，或切换到「进度看板」按阶段查看。「待我处理」集中处理问题和人工验收。

[![工作时间轴的示例项目](docs/screenshots/timeline.png)](docs/screenshots/timeline.png)


- [接入自己的 Codex Cloud 会话](docs/agent-onboarding.md)
- [最终交付审查与烧饼项目的双项测试](docs/judge.md)
- [TRAE 构建和部署](docs/deployment.md)
- [领域模型与上游对应关系](docs/architecture.md)
- [测试记录和界面快照](docs/test-results.md)

## 核心机制（保留自原架构）

- Router–Worker 分离：Router（主会话）评估触发、决定接单/忽略；Worker（执行器）执行工单并报告。
- 事件驱动与异步执行：Trigger → Thread → Eval → Ticket → Assignment → Report，副作用经持久化 Effects 队列在提交后执行。
- 工单及任务生命周期：工单 open→ended（可由人的消息恢复），派工 pending→running→ended，报告 progress/waiting/ready/blocked/failed/dropped。
- Watchdog 与异常恢复：评估超时重排、派工重试、服务重启后 assignmentInterrupted 恢复、Agent 中断后由人重试。
- A2A 跨智能体通信：AI 成员在项目线程中互发消息（触发扇出），互不覆盖。
- 团队编排与上下文管理：Nexus 规划画布 + 成员管理 + 订阅扇出上下文。
- 人工干预和验收：待人工决定（attention）、停止/重试工单、交付验收。

## 部署

- 公网地址：<https://cowork.traesite.cn>（TRAE 一键部署，Node.js 20 单进程，监听 0.0.0.0:8000）。
- 运行时：Node.js 20 单进程（TRAE FunctionWeb），监听 0.0.0.0:8000。
- 数据库：Neon PostgreSQL。工作台使用项目版本号和 ETag，页面不可见时暂停轮询。
- 详细文档见 docs/。

## 许可

MIT。前端 Nexus 工作台来自 dsh-open-a2a-net（MIT），领域模型参考 dsh-superagent-prototype（MIT），见 THIRD_PARTY_NOTICES.md。
