# 最终交付审查

每个项目独立设置规则。负责人在「最终交付审查」为普通项目填写人工检查清单，一行一项。送审后逐项通过或退回。退回的版本需要修改后重新提交。同一项目、规则版本和提交 SHA 只生成一份审查记录。规则修改后保留旧记录，交付需要按新规则审查。

[普通项目的独立清单](screenshots/manual-review.png) · [烧饼项目的双项审查](screenshots/real-results.png)

## 总工如何交付

总工把代码推送到仓库后，在候选仓库中运行以下命令。网站也可以直接填入 40 位 Git 提交号。网页和 CLI 共享同一份结果。

```bash
node /tmp/codex-agent.mjs review "$(git rev-parse HEAD)"
node /tmp/codex-agent.mjs results 审查ID
node /tmp/codex-agent.mjs deliver 审查ID
```

- `review` 返回审查 ID 和检查项。运行 `results` 可以查看每一项的状态和结果。`deliver` 只允许总工或项目负责人在全部通过后登记该 SHA 的交付。该动作保留提交号、时间和交付人。
- 若工单也要强制检查，人类在「直接派单」勾选强制审查，总工在 `ticket-create` 或 `decide` 上加 `--judge`。送审时使用 `review 完整SHA 工单ID` 关联工单。已自动送审的版本会复用原成绩。未通过时会拦截该工单的 `ready` 和人工验收，重新关联新版本后需要重新报告交付。普通任务可独立验收。
- 这里控制平台交付。它不会修改本地提交、替你推送、合并 PR 或更改 GitHub 分支保护。若要在 GitHub 强制执行，需要仓库配置必需的状态检查。

## 仅烧饼项目使用的自动审查

仅为 susuny 的「烧饼搜索第三问第四问」配置 [Unknown_Project](https://github.com/Susuny001/Unknown_Project) 评测端。启动时匹配该项目名称和负责人（名称或邮箱用户名为 susuny 或 susuny001），或该项目名称和已绑定的 `Susuny001/Unknown_Project` 仓库。首次部署也可指定 `FLATBREAD_PROJECT_ID` 为项目 UUID，优先按 ID 定位。同一数据库最多绑定一个项目，不向其他项目提供切换到此测试的入口。

第三问和第四问分别使用各自的十个固定隐藏种子。同一 SHA 的两项检查必须各通过十局。评测端按 FIFO 依次领取各题，某题未通过不会跳过另一题。项目成员无法用手工勾选替代该检查。

初始门槛取自基线仓库 README 的公开目标（每枚第三问 200 秒、第四问 350 秒）。仓库模拟器常量分别为 150 秒和 250 秒。负责人可在「管理审查规则」中分别修改。判定采用 `time_until_strategy_stops_s / total` **严格小于**上限，且全部吃完。最后一口之后继续搜索的模拟时间也计入总用时。平台保留逐局判定、耗时和取食数，不公开种子。修改阈值或重置密钥均保留原种子。

在「GitHub 仓库」完成仓库绑定和签名 Webhook 配置，订阅 Pushes。默认收到该仓库已验签的分支推送时，自动对分支最新提交排队，忽略删除分支事件。可在「管理审查规则」中关闭。没有 Webhook 时，CLI 或网页送审同样可用。结果通知总工和已关联工单的执行者。

## 评测端首次配置

1. 负责人进入「最终交付审查 → 管理审查规则」，确认两道题的上限并生成评测端密钥。
2. 把只显示一次的密钥保存到专用评测机的秘密管理工具中。不要发给参评者、放进项目代码或写入网站公开配置。密钥授予读取种子和提交成绩的权限。丢失时由负责人重新签发。
3. 准备一台独立可信的 Linux 机器，安装 Git、Python 3.11+ 和 Docker。建议使用专用虚拟机和 rootless Docker，限制机器访问其他服务的能力。TRAE 只需部署网站。评测端主动通过 HTTPS 请求网站，无需开放入站端口。

在可信的 `ez_coagents` 仓库根目录执行以下 Bash 命令。评测机只需一份 Git 对象库。可使用部分克隆并跳过检出。已有包含基准提交的可信仓库时可以省略克隆。

```bash
git clone --no-checkout --filter=blob:none https://github.com/Susuny001/Unknown_Project.git ../Unknown_Project
docker build -t cowork-strategy:1 - < judge/Dockerfile
read -rsp '输入评测端密钥 ' JUDGE_TOKEN
export JUDGE_TOKEN
export JUDGE_URL=https://cowork.traesite.cn
python3 -I judge/runner.py ../Unknown_Project --fetch
```

`--fetch` 每次领取任务后从该仓库预先配置的 origin 拉取提交。私有仓库使用只读 Git 身份。默认只读取本地已有对象。加 `--once` 只检查一次队列，适合调试。长期运行请使用进程管理器在网络故障后重启。网站显示「评测端最近连接」后即可提交。

`--once` 每次最多处理一题，两项审查都要完成时请持续运行。评测端异常时可在网页重试异常项。运行一小时未回报的任务可以重新领取，旧凭证随之失效。长时间「排队中」请检查评测端是否在线、密钥是否有效。「评测端异常」请检查本机能否读取提交、依赖是否存在以及策略是否超时。

每局结束即回收容器。测试环境的镜像约 197 MB，基线浅克隆的 Git 目录约 9.8 MiB。实际磁盘使用量取决于 Git 历史、镜像缓存和提交数。每个种子不需要单独检出代码。当前实现只使用每题十局，没有启用 1000 局基线比较。

## 执行边界

- 可信端校验基准提交 `62025998c162bedd016e41f0d2f3f4e1abf65304` 中 `solution/flatbread_simulator.py` 的 SHA-256。它在容器外生成地图并计分。参评代码只能通过标准输入输出请求 Robot 操作。
- 每局在新容器中运行候选提交的 `solution/` 顶层 Python 文件，调用 `flatbread_search.solve(robot, question)`。镜像包含 Python 3.12 和 NumPy。容器没有网络、宿主目录、评测密钥或完整地图，使用只读根文件系统、临时工作目录、1 CPU、1 GiB 内存和 240 秒实际运行上限。
- 平台验证评测端令牌、领取凭证、种子顺序和十局数据，再自行计算判定。评测机管理员属于信任边界。固定样本保证各版本面对同一组地图，不能证明对未见地图的泛化能力。

[查看一次真实双项基线评测](screenshots/real-results.png)
