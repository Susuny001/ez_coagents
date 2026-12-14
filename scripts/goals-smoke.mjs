import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
const host = 'http://127.0.0.1:8123'
let pid, user
async function call(path, body, token, fail = false) {
  const response = await fetch(host + path, {
    headers: {
      ...(token ? { Authorization: 'Bearer ' + token } : { Cookie: 'st_session=' + user }),
      'Content-Type': 'application/json',
      ...(pid ? { 'X-Project-Id': pid } : {}),
    },
    method: body ? 'POST' : 'GET',
    body: JSON.stringify(body),
  })
  const r = await response.json()
  assert.equal(response.ok && r.ok !== false, !fail, path + ' ' + (r.error ?? ''))
  return r
}
const agent = (token, path, body, fail) => call('/api/v1/agent/' + path, body, token, fail)
const web = (path, body, fail) => call('/__dsh_a2a/' + path, body, null, fail)
const action = (action, b) => web('superagent', { action, ...b })
const cli = (token, ...args) =>
  JSON.parse(
    execFileSync(process.execPath, ['cli/codex-agent.mjs', ...args], {
      env: { ...process.env, SUPERNET_URL: host, SUPERNET_TOKEN: token },
    }),
  )
user = (
  await call('/api/auth/register', { name: '小北', email: randomUUID() + '@test.dev', password: randomUUID() })
).token
pid = (await call('/api/projects', { name: '分布式算法组' })).projectId
const [A, B, F, G] = await Promise.all(
  ['Atlas', 'Dot', 'F', 'G'].map(
    async (name, i) =>
      (await call('/api/projects/' + pid + '/agents', { name, role: i < 2 ? 'router' : 'worker' })).token,
  ),
)
const inbox = async (token, kind) => (await agent(token, 'inbox')).messages.filter((m) => m.kind === kind)
await action('settings', { settings: { router: 'Atlas', goal: '稳定通过十局' } })

assert.equal(cli(B, 'doctor').role, 'router')
assert.equal(cli(B, 'connect').you.name, 'Dot')
const details = async (id) => (await agent(B, 'ticket/' + id)).ticket
const version = async (id) => (await details(id)).latest_report.at
const make = (title, extra = {}, token = B, fail = false) =>
  agent(token, 'ticket-create', { title, scope: '压缩运行时间', requestId: randomUUID(), ...extra }, fail)
await action('request', { text: '总任务', router: 'Dot' })
const candidate = (await inbox(B, 'candidate'))[0].payload.triggerIds
await agent(B, 'decide', { triggerIds: candidate, kind: 'accept' }, true)
const decided = cli(B, 'decide', ...candidate, '--kind', 'goal', '--title', '总任务', '--scope', '完整交付')
assert(decided.ticketId && !decided.assignmentId)
const goal = { kind: 'goal', title: '总任务', scope: '改进', router: 'Dot', requestId: 'human-root' }
const { ticketId: g, assignmentId } = await web('ticket-create', goal)
assert(g && !assignmentId)
assert.equal((await web('ticket-create', goal)).ticketId, g)
assert.equal((await details(g)).mandate.router, 'Dot')
assert.deepEqual((await details(g)).assignments, [])
await web('ticket-create', { ...goal, member: 'F' }, true)
await make('伪造目标', { kind: 'goal' }, F, true)
await make('第四问总目标 | 全清', { member: 'F' }, B, true)
await make('第四问阶段一 | 每局平均 ≤ 500 秒/件', { member: 'F', parentId: g }, B, true)
await make('未授权', { parentId: g, member: 'F' }, A, true)
await agent(F, 'report', { ticketId: g, state: 'progress', summary: '错误' }, true)
await agent(B, 'exit', {}, true)
await agent(B, 'heartbeat', { session: 'ended' }, true)
const stage = (title) =>
  cli(
    B,
    'goal-create',
    '--kind',
    'milestone',
    '--parent',
    g,
    '--title',
    title,
    '--scope',
    '证据',
    '--request-id',
    randomUUID(),
  ).ticketId
const m = stage('500 秒'),
  n = stage('450 秒')
assert(m && n)
assert.equal((await inbox(F, 'assignment')).length, 0)
await make('提前派工', { parentId: n, member: 'F' }, B, true)
const { ticketId: w, assignmentId: job } = await make('调整规划', { parentId: m, member: 'F' })
await agent(F, 'ack', { assignmentId: job })
const evidence = { method: '局部搜索', test: '单测通过', evidence: 'tests/results.txt', next: '复核' }
const deliver = (ticketId, fail = false, token = B) =>
  agent(token, 'goal-report', { ticketId, submit: true, summary: '全部符合', evidence }, fail)
await deliver(g, true)
await deliver(m, true)
const ready = { ticketId: w, state: 'ready', summary: '缩短时间' }
await agent(F, 'report', ready, true)
const report = () =>
  cli(
    F,
    'report',
    w,
    'ready',
    '--method',
    '局部搜索',
    '--test',
    '单测通过',
    '--evidence',
    'log',
    '--next',
    '复核',
    '--before',
    '500',
    '--after',
    '470',
    '--unit',
    '秒',
    '--direction',
    'lower',
    '--',
    '缩短时间',
  )
report()
const at = await version(w)
const assess = { ticketId: w, reportAt: at, reason: '核实成绩', action: 'approve' }
await agent(A, 'assess', assess, true)
await agent(F, 'assess', assess, true)
cli(B, 'return', w, '--at', at, '--', '请补交')
assert.equal((await details(w)).latest_report, null)
report()
await agent(B, 'assess', assess, true)
cli(B, 'approve', w, '--at', await version(w), '--', '证据完整')
assert.equal((await details(w)).ended.by, 'Dot')
await deliver(m)
assert.equal((await details(m)).ended.outcome, 'approved')
await deliver(n)
await deliver(g)
await agent(B, 'assess', { ...assess, ticketId: g, reportAt: await version(g) }, true)
await action('approve', { ticket_id: g, reportAt: await version(g) })
assert((await details(g)).ended)
console.log('总工独占目标、里程碑顺序、结构化交付、总工退回与复核、人工终验通过')
const task = (action, ids, extra = {}, fail = false) => web('tasks', { action, ids, ...extra }, fail)
const legacy = await make('旧项目', { member: 'F' })
const root = legacy.ticketId
const { ticketId: old } = await make('旧阶段', { member: 'G', parentId: root })
await agent(F, 'ack', { assignmentId: legacy.assignmentId })
await task('convert', [root], { kind: 'goal', router: 'Dot' })
await task('convert', [old], { kind: 'milestone', parentId: root })
await agent(F, 'ack', { assignmentId: legacy.assignmentId }, true)
await agent(F, 'report', { ...ready, ticketId: root, evidence }, true)
await agent(F, 'judge', { ticketId: root, revision: 'a'.repeat(40) }, true)
await task('edit', [root], { title: '新标题', scope: '更新要求' })
assert.equal((await details(root)).title, '新标题')
const { ticketId: t1, assignmentId: a1 } = await make('迁移分支', { parentId: root, member: 'F' })
const { ticketId: t2 } = await make('复查模型', { parentId: root, member: 'G' })
const { ticketId: t3 } = await make('验证', { parentId: t1, member: 'G' })
await task('move', [t1], { parentId: t3 }, true)
await task('move', [t1, t2], { parentId: old })
assert.equal((await details(t1)).mandate.parentId, old)
await task('handover', [root], { router: 'Atlas', note: '算法和证据已交接' })
assert.equal((await details(t3)).mandate.router, 'Atlas')
for (const token of [A, B, F]) await agent(token, 'tasks', { action: 'trash', ids: [t1] }, true)
await task('trash', [t1, t2])
assert.equal((await web('trash')).items.length, 3)
await agent(F, 'ack', { assignmentId: a1 }, true)
await task('restore', [t1, t2])
assert.equal((await web('trash')).items.length, 0)
assert.equal((await details(t3)).ended.outcome, 'stopped')
cli(B, 'state', 'save', '--', '继续检查里程碑')
cli(B, 'exit', '--confirm-exit', '--', '公开说明')
assert(cli(B, 'doctor').session_ended_at)
assert.equal(cli(B, 'connect').state.blob, '继续检查里程碑')
assert.equal(cli(B, 'doctor').session_ended_at, null)
console.log('旧单转换、回收授权、批量移动、换总工、递归删除和历史恢复通过')
