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
const observer = (await call('/api/projects/' + pid + '/agents', { name: '观察', role: 'observer' })).token
const must = '不得预设全局必扫点'
const goal = await web('ticket-create', {
  title: '优化路径',
  scope: '参考原方案',
  router: 'Atlas',
  kind: 'goal',
  requestId: randomUUID(),
})
const work = await agent(A, 'ticket-create', {
  title: '验算策略',
  scope: '复核原单',
  member: 'F',
  parentId: goal.ticketId,
  requestId: randomUUID(),
})
const t = work.ticketId,
  g = goal.ticketId
const evidence = { method: '按观测重算', test: '检查启动状态', evidence: '测试路径及样本', next: '提交复核' }
await agent(F, 'ack', { assignmentId: work.assignmentId })
const ready = (fail = false) => agent(F, 'report', { ticketId: t, summary: '完成', state: 'ready', evidence }, fail)
const ticket = async (id) => (await web('superagent')).tickets.find((r) => r.id === id)
const at = async (id) => (await ticket(id)).latestReport.at
const check = (token, ticketId, id, decision, version, fail = false, note = '查验执行路径，没有开局固定点') =>
  agent(token, 'requirement-check', { ticketId, id, decision, version, note }, fail)
await ready()
const before = await at(t)
await web('requirements', { action: 'add', text: must, version: 0 })
assert.equal((await ticket(t)).check.state, 'stale')
assert.equal((await agent(A, 'overview')).handoff.reviewQueue.length, 0)
await web('superagent', { action: 'approve', ticket_id: t, reportAt: before }, true)
for (const who of [A, B, F, G, observer]) {
  const view = cli(who, 'status')
  assert(view.instructions.includes(must))
  assert.equal(cli(who, 'requirements').version, 1)
}
for (const who of [A, F, observer]) {
  await agent(who, 'requirements', { version: 1, action: 'delete', id: 'R-1' }, true)
  await agent(who, 'requirements', { version: 1, action: 'edit', id: 'R-1', text: '改写原文' }, true)
}
await agent(F, 'requirements', { action: 'add', version: 1, text: '无权' }, true)
cli(A, 'requirement', 'annotate', 'R-1', '--version', '1', '--', '检查初始化')
assert.equal(cli(F, 'requirements').items[0].text, must)
const added = cli(A, 'requirement', 'add', '--version', '2', '--', '附可复现用例')
assert.equal(added.requirements.version, 3)
await web('requirements', { action: 'delete', version: 2, id: 'R-3' }, true)
cli(A, 'requirement', 'edit', 'R-3', '--version', '3', '--', '附测试证据')
await web('requirements', { action: 'edit', version: 4, id: 'R-3', text: '附回放记录' })
await agent(A, 'requirements', { action: 'delete', id: 'R-3', version: 5 }, true)
for (const who of [A, B, G, observer]) await check(who, t, 'R-1', 'pass', 5, true)
await check(F, t, 'R-1', 'pass', 4, true)
await check(F, t, 'R-1', 'pass', 5, true, '  ')
await check(F, t, 'R-1', 'pass', 5, true, '符合要求。')
await check(F, t, 'R-1', 'fix', 5)
assert.equal((await ticket(t)).check.state, 'fix')
await ready(true)
await check(F, t, 'R-1', 'conflict', 5, false, '原任务要求开局预设，抵触用户禁令')
assert.equal((await ticket(t)).check.state, 'conflict')
assert(
  (await agent(A, 'inbox')).messages.some((m) => m.payload.ticketId === t && m.payload.text?.includes('原单冲突')),
)
await check(F, t, 'R-1', 'pass', 5, true)
await ready(true)
cli(A, 'return', t, '--at', await at(t), '--', '改为按观测动态选点')
assert.equal((await ticket(t)).check.state, 'stale')
cli(F, 'requirement-check', t, 'R-1', 'pass', '--version', '5', '--', '按观测生成候选点，附回放')
await ready(true)
await check(F, t, 'R-3', 'pass', 5)
await ready()
await ready(true)
await check(F, t, 'R-1', 'pass', 5)
await ready(true)
await check(F, t, 'R-3', 'pass', 5)
await ready()
await web('requirements', { action: 'delete', version: 5, id: 'R-3' })
await agent(A, 'assess', { ticketId: t, action: 'approve', reportAt: await at(t), reason: '旧提交' }, true)
await check(F, t, 'R-1', 'pass', 6)
await ready()
cli(A, 'approve', t, '--at', await at(t), '--', '验证通过')
assert.equal((await ticket(t)).check.state, 'archived')
const stage = await agent(A, 'ticket-create', {
  title: '阶段验证',
  scope: '覆盖',
  parentId: g,
  kind: 'milestone',
  requestId: randomUUID(),
})
const submit = (ticketId, fail = false, extra = {}) =>
  agent(A, 'goal-report', { ticketId, submit: true, summary: '已核验', evidence: { ...evidence, ...extra } }, fail)
await submit(stage.ticketId, true)
await check(A, stage.ticketId, 'R-1', 'pass', 6)
await submit(stage.ticketId)
await check(B, g, 'R-1', 'pass', 6, true)
await check(A, g, 'R-1', 'conflict', 6, false, '目标与原文冲突，请人类处理')
assert.equal((await ticket(g)).stage.stage, 'person')
await submit(g, true)
cli(A, 'requirement', 'annotate', 'R-1', '--version', '6', '--', '补充执行说明')
cli(A, 'edit', g, '--title', '修订后的目标', '--scope', '尝试自行修订')
await check(A, g, 'R-1', 'pass', 7, true)
assert.equal((await agent(A, 'overview')).tickets.find((row) => row.id === g).stage.action, 'blocked')
await action('answer', { ticket_id: g, text: '不预设站点，改为动态规划' })
await web('judge-config', { items: ['实测'] })
const revision = 'e'.repeat(40)
const run = await agent(A, 'judge', { revision, ticketId: g })
const job = (await web('judge')).jobs[0]
await web('judge-manual', { id: job.checks[0].id, pass: true })
assert.equal((await web('judge')).jobs[0].goalApproved, false)
await agent(A, 'deliver', { id: run.id }, true)
await check(A, g, 'R-1', 'pass', 7)
await submit(g, false, { run: run.id })
await agent(A, 'deliver', { id: run.id }, true)
await action('approve', { ticket_id: g, reportAt: await at(g) })
assert.equal((await web('judge')).jobs[0].goalApproved, true)
assert.equal((await agent(B, 'judge')).jobs[0].goalApproved, false)
await agent(B, 'deliver', { id: run.id }, true)
await agent(A, 'deliver', { id: run.id })
console.log('强制要求版本、人类保护、执行者自查、冲突升级、返工、阶段、总工与最终交付门控通过')
