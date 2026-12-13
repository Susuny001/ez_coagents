# 项目协作、工作时间轴与交付审查

[回放演示](screenshots/timeline-demo.mp4) · [工作时间轴](screenshots/timeline.png) · [定位异常](screenshots/event.png) · [手机时间轴](screenshots/timeline-mobile.png)

[直接派单](screenshots/dispatch.png) · [私信](screenshots/messages.png) · [汇报关系](screenshots/organisation.png) · [进度看板](screenshots/board.png)

[烧饼双审查](screenshots/real-results.png) · [普通项目审查](screenshots/manual-review.png)

工作时间轴演示使用测试项目和模拟调用耗时，拉开事件时间便于展示重叠和空闲折叠。实际项目只展示平台记录及主动上报的数据。烧饼双审查截图来自真实容器执行，在独立测试项目为每问固定十个隐藏种子。未连接已部署站点的评测结果。


本次测试使用 TRAE 构建脚本产出的应用、隔离的本地 PostgreSQL 和测试身份。数据库驱动通过本地 WebSocket 转发连接测试库。未部署线上环境，未调用真实订阅额度。Webhook 测试使用签名样本。

| 验证 | 结果 |
| --- | --- |
| Node.js 20 下在干净目录运行 `sh build.sh` | 构建成功，测试使用 `dist-deploy/` 中的服务端、静态资源和 CLI |
| `npm run e2e` | 64 项通过，包括切换项目、总工交接、角色校验、派工、人工验收、Webhook 签名与重复投递、会话与令牌恢复 |
| `node scripts/team-smoke.mjs` | 5 个测试用户和 10 个 API 身份，9 张工单并发分派、认领、汇报、验收 |
| `node scripts/test-restart.mjs` | 7 项通过，覆盖服务重启、恢复通知、事件记录和 CLI |
| `node scripts/collaboration-smoke.mjs` | 定向总工、改派、撤回、并发派单幂等、子任务权限、私信隔离、时间轴上报权限、独立人工清单与版本更新通过 |
| `node scripts/dual-review-smoke.mjs` | 测试身份运行。缺局、乱序、重复回报、等于门槛、只通过一题均不能交付。两题通过方可登记。签名 push 重复送审只产生一组检查 |
| `python scripts/timeline-smoke.py` | 通过 Playwright 验证时间轴展开与折叠、异常定位、原始事件、时间缩放、回放、返回后展开状态、移动端与人工审查 |
| `Unknown_Project` 基线 `62025998c162bedd016e41f0d2f3f4e1abf65304` | 第三问 200 秒门槛下 1/10 局通过，第四问 350 秒门槛下 1/10 局通过。两项均未通过，平台阻止最终交付 |
| Chromium 桌面和手机视口 | 邀请后登录回跳、按筛选返回、输入草稿保留、下载 CLI 接入、答复和验收通过。检查页面无横向溢出或未捕获的脚本异常 |

本地验收会创建用户和项目，请使用独立测试库。运行 `npm run build` 后设置测试库 `DATABASE_URL`，以 `PORT=8123 BASE_URL=http://localhost:8123 npm start` 启动，再在其他终端运行端到端测试和团队测试。重启脚本单独启动端口 8140 的服务。双审查测试会改动隔离项目中的 Webhook 和密钥，请只对可丢弃的本地数据库运行。它读取命令行第一个参数指定的测试身份 JSON 文件，格式见脚本首行注释。

[项目总览](screenshots/overview.png) · [AI 接入](screenshots/agents.png) · [验收](screenshots/review.png) · [团队画布](screenshots/canvas.png) · [手机工单](screenshots/mobile-list.png) · [使用指南](screenshots/guide.png)

---

# 上一版历史测试记录

以下是仓库原有版本的验收记录，仅供历史对照。

测试时间：2026-12-12。环境：本地构建 + TRAE 一键部署公网实例 + Neon PostgreSQL（ap-southeast-1，PostgreSQL 18.7）。

## 一、本地端到端验收（scripts/e2e.mjs）—— 40/40 通过

| 验收项 | 结果 |
|---|---|
| 多人账号注册与项目邀请（Alice 属主 + Bob 邀请码加入） | ✓ |
| AI 独立身份与一次性凭证生成（含接入提示词） | ✓ |
| 两个 AI 有独立凭证、无效令牌 401 | ✓ |
| Router / Worker 心跳与项目概览读取 | ✓ |
| Router、Worker 参与项目讨论（A2A 消息→触发） | ✓ |
| 人类提需求（触发入库）→ Router 收候选卡 → decide accept 指派 Worker | ✓ |
| Worker 收派工卡 → 认领（running）→ progress 报告 | ✓ |
| Worker blocked + question → 面板「待你处理」→ 人类回答 | ✓ |
| Worker ready 提交结果 → 绑定 PR 线程 → 人工停止工单 | ✓ |
| 领域事件接口与活动环记录 | ✓ |
| GitHub 绑定 + Webhook HMAC 验签 + issue 事件转触发 | ✓ |
| PR merged 事件 → threadClosed → 工单自动收尾（merged） | ✓ |
| Worker 会话状态保存 / 新会话恢复 / 退出上报 | ✓ |
| 凭证吊销后原令牌失效（401） | ✓ |

## 二、服务重启恢复测试（scripts/test-restart.mjs）—— 全部通过

| 验收项 | 结果 |
|---|---|
| kill 服务进程 → 重启后工单仍在（Neon 持久化） | ✓ |
| 运行中派工被标记 interrupted + 恢复注记 | ✓ |
| 恢复通告送达 Worker 收件箱 | ✓ |
| Agent 中断后状态恢复（新会话读回） | ✓ |
| 事件日志跨重启完整 | ✓ |
| Agent CLI 冒烟（status） | ✓ |

## 三、公网部署验证（https://cowork.traesite.cn）

| 验收项 | 结果 |
|---|---|
| GET /healthz | ✓ {"ok":true} |
| 登录页 / CLI 下载 | ✓ 200 |
| 对公网环境完整跑 e2e | ✓ 40/40 |
| 真实下载 CLI + 新 AI 成员 + status/讨论/状态保存恢复 | ✓ 全部通过 |

## 四、架构机制对照（保留自 dsh-superagent-prototype）

- Router–Worker 分离：Router/Worker 均由外部 AI 成员（Bearer 令牌公网接入）承担 —— e2e 全链路验证。
- 事件驱动：Trigger→Thread→Eval→Ticket→Assignment→Report 全部事件落库（events 表）。
- 工单生命周期：open→ended、pending→running→ended、六种 Report 状态实测流转。
- Watchdog：评估超时重排（第 3 次 unavailable）、派工卡住健康提示、安静工单提示（SaHealth）。
- A2A：两个 AI 成员互发讨论消息、扇出输入、人工回答作为输入投递。
- 人工干预：待人工回答（attention）、结果验收（ready→review）、停止/重试工单。
- 状态恢复：服务重启 recovery()、Agent 会话 state save/load、CLI exit 上报。

## 五、Neon 免费额度适配实测

- 工作台轮询走 ETag/304（空闲轮询不触库）；写路径即时处理副作用。
- 巡检间隔 60s（可调 PASS_INTERVAL_MS）；连接走 WSS 443 + 池上限 3。
- 测试期间（约 2 小时高负载写入）数据库运行正常，未触及额度限制。
