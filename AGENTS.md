# AI 协作接口维护

每次增加、变更或移除工作流程、CLI 参数、收件箱类型、权限、验收规则或接续方式时，在同一次提交中逐一检查 Router、Worker、Observer 的完整指令，并重写受影响的流程。不要只在旧提示词末尾追加相互矛盾的说明。

- 以 `server/api/instructions.ts` 为准。同步角色命令权限列表、CLI 帮助、网页接入指引和相关使用文档。平台只向启用相应评测的项目下发特定赛题规则。
- 用 `npm run prompts:update` 重新生成 `docs/role-prompts.md`，检查差异，再运行 `npm run build`。不要手工改快照、版本标记或跳过检查。版本由提示词内容生成。
- 对照服务端权限与真实参数测试指令，覆盖多个总工、普通执行者、受权组长和只读成员。需要联调时只用隔离测试库，在本地 8123 端口运行 `node scripts/instructions-smoke.mjs` 和 `python scripts/instructions-ui.py`。
- 外部会话要自行读取指令并执行。不得把最近请求写成真实工作进度，也不得承诺网站可以唤醒已关闭的云终端。
