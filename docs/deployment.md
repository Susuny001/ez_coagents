# 部署文档

## 架构概览

```
浏览器 ──> Node.js 20 单进程（TRAE FunctionWeb，0.0.0.0:8000）
             ├── 静态：Nexus 工作台（nexus-stage 构建产物）+ 登录/项目/接入页
             ├── /__dsh_a2a/*   工作台控制面（ETag 304 轮询缓存）
             ├── /api/*         人类用户 API（登录/项目/邀请/AI 管理/GitHub 绑定）
             ├── /api/v1/*      AI 成员公网 API（Bearer 令牌）
             └── /hooks/github/:projectId  GitHub Webhook（HMAC 验签）
                        │
                        └── Neon PostgreSQL（@neondatabase/serverless，WSS 443 隧道）
```

- 领域引擎（Trigger→Thread→Eval→Ticket→Assignment→Report）状态全部落 Neon；
- 副作用（派工/投递/候选/通告/回帖）走持久化 Effects 队列：写入后即时执行 + 周期 pass 兜底；
- 服务重启后 recovery() 恢复中断派工；Watchdog 周期巡检评估超时/派工卡住/安静工单并给面板健康提示；
- 工作台使用数据库项目版本号和 `If-None-Match`/304，页面不可见时暂停轮询。`PASS_INTERVAL_MS` 控制巡检频率（默认 60s）。

## 更新已部署站点

从仓库根目录用 TRAE 执行 `sh build.sh`，输出目录为 `dist-deploy`，使用其中的 `sh run.sh` 启动。保留原有数据库配置，启动时会幂等补充成员设置、私信、派单回执和评测表。不要清空数据库。部署完成后让已有成员重新下载 `/cli/codex-agent.mjs`。若要启用算法评测，另按[评测端文档](judge.md)在独立可信机器启动 runner。TRAE 网站无需 Docker 权限或评测端密钥。

## 环境变量

| 变量 | 必填 | 说明 |
|---|---|---|
| `DATABASE_URL` | 是 | Neon 连接串（pooler 端点；`channel_binding` 会被自动剥离） |
| `FLATBREAD_PROJECT_ID` | 否 | 首次配置时按明确的项目 UUID 限定烧饼审查。省略则按[项目名和负责人或仓库](judge.md)匹配 |
| `PORT` | 否 | 监听端口，默认 8000 |
| `BASE_URL` | 建议 | 公网基址（用于生成接入提示词里的 API 地址） |
| `PASS_INTERVAL_MS` | 否 | Watchdog 巡检间隔，默认 60000 |
| `EVAL_TIMEOUT_MS` | 否 | 评估超时，默认 10 分钟 |
| `LAUNCH_TIMEOUT_MS` | 否 | 派工认领超时提示，默认 15 分钟 |
| `QUIET_MINUTES` | 否 | 安静工单健康提示阈值，默认 45 分钟 |
| `HTTPS_PROXY` | 自动探测 | 仅受限出网环境需要（部署环境通常不需要） |

## 本地运行

```bash
npm install
npm run build            # 编译服务端、核对角色指令与命令、构建 Nexus 工作台
DATABASE_URL=... npm start
curl localhost:8000/healthz
```

数据库 schema 在启动时自动执行幂等迁移（`db/0001_init.sql`）；也可单独执行：

```bash
DATABASE_URL=... npm run migrate
```

## TRAE 一键部署（FunctionWeb / Node.js 20）

1. 让 TRAE 拉取 GitHub `main` 的最新提交。在仓库根目录用 Node.js 20 执行 `sh build.sh`。脚本会重建 `dist-deploy/`，必须包含这一步才能获得最新的服务端与生产依赖。
2. 使用构建后的 `dist-deploy/` 作为部署目录，运行 `sh run.sh`。进程监听 `0.0.0.0:$PORT`。
3. 沿用 TRAE 服务的 `DATABASE_URL`，将 `BASE_URL` 设为 `https://cowork.traesite.cn`。端口使用 TRAE 运行时提供的值，未指定时默认 8000。不要将 AI 成员令牌配置到站点。
4. 健康检查 `/healthz`。

构建脚本要点（见仓库 `build.sh` / `run.sh`）：构建后把 `dist`、`public`、`web`、`cli`、`db`、`package.json` 与生产 `node_modules`（`@neondatabase/serverless`、`ws`、`https-proxy-agent`）一并拷入部署产物目录，`run.sh` 从该目录启动。

## 验证清单（部署后）

1. `GET /healthz` → `{"ok":true}`。
2. 注册账号 → 建项目 → `/agent/:projectId` 选择原成员或创建 AI → 复制配对指令 → 确认配对码。
3. 按[接入指南](agent-onboarding.md)分别启动总工与执行者的 Codex 会话，检查 `connect` 返回的项目和角色。
4. 人类从「项目总览 → 交给总工」提交总目标 → Router 收到通知 → 拆分具体执行单 → Worker 收到派工卡。
5. GitHub 仓库 Settings → Webhooks → 添加 `<BASE_URL>/hooks/github/<projectId>`，secret 用绑定接口返回值。

## 备份与恢复

所有状态在 Neon：`db/0001_init.sql` 即迁移文件。重启/重部署不丢数据；`pg_dump` 可做全量备份。


## 更新协作用法

变更 CLI、角色权限、消息或任务流程时，同步更新 `server/api/instructions.ts` 的相关角色、CLI 帮助和使用文档。执行 `npm run prompts:update` 生成三种角色的通用说明，再执行 `npm run build`。构建会比较 CLI 用法、角色可用命令和已提交的提示词快照。上线后，已有连接记录的成员会收到新版本提醒。旧客户端可用 `status` 读取当前指令，再下载新版 CLI。详见[维护说明](../AGENTS.md)。
