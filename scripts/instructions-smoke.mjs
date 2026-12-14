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
  await call('/api/auth/register', {
    name: '项目负责人',
    email: randomUUID() + '@test.dev',
    password: randomUUID(),
  })
).token
pid = (await call('/api/projects', { name: '角色指令回归' })).projectId
const create = async (name, role) => (await call('/api/projects/' + pid + '/agents', { name, role })).token
const R = await create('Dot', 'router'),
  R2 = await create('Atlas', 'router')
const A = await create('A', 'worker'),
  B = await create('B', 'worker'),
  C = await create('C', 'worker')
const O = await create('Finn', 'observer')
const settings = {
  goal: '测试项目总要求',
  routerPrompt: '独有规则甲',
  workerPrompt: '独有规则乙',
  observerPrompt: '独有规则丙',
  delivery: '交付前对照',
}
await action('settings', { settings })
await web('profile', { name: 'B', manager: 'A', title: '复验员', prompt: '只复验已确认版本' })
for (const [token, name, role, label] of [
  [R, 'Dot', 'router', '甲'],
  [B, 'B', 'worker', '乙'],
  [O, 'Finn', 'observer', '丙'],
]) {
  const preview = await web('instructions?member=' + name)
  const overview = cli(token, 'connect')
  const { instructions, instructionsVersion } = overview
  assert.equal(cli(token, 'instructions').instructions, instructions)
  assert.equal(preview.instructions, instructions)
  assert.equal(preview.instructionsVersion, instructionsVersion)
  assert.equal(cli(token, 'status').instructionsVersion, instructionsVersion)
  assert.equal(overview.you.role, role)
  assert(instructions.includes(settings.goal) && instructions.includes(settings.delivery))
  assert(instructions.includes('独有规则' + label))
  assert.equal(instructions.match(/独有规则/g).length, 1)
  assert(!instructions.includes('烧饼'))
  if (token === B) assert(instructions.includes('复验员') && instructions.includes('直属上级 · A'))
  if (token === O)
    assert(
      !overview.commands.some((c) =>
        ['approve', 'dm', 'edit', 'report', 'message', 'review', 'decide'].includes(c),
      ),
    )
}
await web('instructions?member=不存在', undefined, true)
assert(cli(A, 'status').commands.includes('ticket-create --parent'))
assert(!cli(B, 'status').commands.includes('ticket-create --parent'))
await agent(O, 'message', { text: '越权' }, true)
await agent(O, 'messages', { to: 'Dot', text: '越权' }, true)
await agent(O, 'ticket-create', { member: 'A', title: '越权', scope: 'x', requestId: 'x' }, true)
await agent(A, 'assess', { ticketId: 'x', reportAt: 'x', action: 'approve', reason: '越权' }, true)
const initial = cli(O, 'status')
await action('settings', { settings: { observerPrompt: '新观察要求' } })
assert.notEqual(cli(O, 'status').instructionsVersion, initial.instructionsVersion)
assert((await agent(O, 'inbox')).messages.some((m) => m.kind === 'notice' && m.payload.text.includes('status')))
console.log('三类角色、个人说明、观察员权限、成员预览与接续提示一致')
await action('message', { text: '讨论中的公开信息' })
await web('messages', { to: 'Dot', text: '不进讨论的私信' })
cli(A, 'message', '--', '请补 --evidence 和 --test 字段')
const discussion = cli(R, 'discussion')
assert(discussion.messages.some((m) => m.text === '讨论中的公开信息'))
assert(discussion.messages.some((m) => m.text === '请补 --evidence 和 --test 字段'))
assert(!JSON.stringify(cli(O, 'discussion')).includes('不进讨论的私信'))
await action('request', { text: '新需求', router: 'Dot' })
const [candidate] = (await agent(R, 'inbox')).messages.filter((m) => m.kind === 'candidate')
assert.deepEqual(cli(R, 'status').handoff.pending[0].triggerIds, candidate.payload.triggerIds)
assert.equal(cli(R2, 'status').handoff.pending.length, 0)
const goal = cli(
  R,
  'decide',
  ...candidate.payload.triggerIds,
  '--kind',
  'goal',
  '--title',
  '总目标',
  '--scope',
  '对照回归',
)
const assign = (router, member, title, parentId) =>
  agent(router, 'ticket-create', { member, title, parentId, scope: '复核一组样本', requestId: randomUUID() })
const x = await assign(R, 'A', '复核边界', goal.ticketId)
const y = await assign(R, 'B', '对照基线', goal.ticketId)
const z = await assign(R2, 'B', '其他分支')
const q = await assign(R, 'A', '独立反例', goal.ticketId)
const board = cli(R, 'dispatch', goal.ticketId)
assert.equal(board.childCount, 3)
assert(board.tasks.some(t => t.id === x.ticketId && t.member === 'A'))
assert(!board.tasks.some(t => t.id === z.ticketId))
assert(board.tasks.some(t => t.id === q.ticketId))
assert(board.workers.find(w => w.name === 'B').load.includes(z.ticketId))
assert.equal(cli(R, 'dispatch', x.ticketId).childCount, 0)
await agent(R2, 'dispatch?parent=' + goal.ticketId, undefined, true)
for (const token of [O, A, B]) await agent(token, 'dispatch', undefined, true)
const report = (token, t, state = 'ready') => {
  cli(token, 'ack', t.assignmentId)
  return cli(
    token,
    'report',
    t.ticketId,
    state,
    '--method',
    '对照实验',
    '--test',
    '本地完成',
    '--evidence',
    '结果文件',
    '--next',
    '复核',
    '--',
    '完成本轮',
  )
}
report(A, x)
report(B, y)
report(B, z)
const queue = () => cli(R, 'status').handoff
const drain = async () => {
  const messages = (await agent(R, 'inbox')).messages
  if (messages.length) await agent(R, 'inbox-read', { ids: messages.map((m) => m.id) })
}
await drain()
const inbox = cli(R, 'listen', '--wait', '0')
assert.equal(inbox.patrolSeconds, 60)
assert.equal(inbox.count, 0)
assert.deepEqual(
  inbox.patrol.reviewQueue.map((m) => m.ticketId),
  [x.ticketId, y.ticketId],
)
assert(!JSON.stringify(inbox.patrol.reviewQueue).includes(z.ticketId))
assert.deepEqual(inbox.patrol.workers.find((m) => m.name === 'B').otherWork, [z.ticketId])
assert.deepEqual(inbox.patrol.workers.find((m) => m.name === 'A').pending, [q.ticketId])
assert(inbox.patrol.workers.find((m) => m.name === 'C').noOpenWork)
assert.equal(inbox.patrol.workers.find((m) => m.name === 'A').connection, 'recent')
const [first, second] = inbox.patrol.reviewQueue
cli(R, 'return', first.ticketId, '--at', first.reportAt, '--', '请补基线')
cli(R, 'approve', second.ticketId, '--at', second.reportAt, '--', '已核对证据')
assert.equal(queue().reviewQueue.length, 0)
cli(A, 'report', x.ticketId, 'blocked', '--question', '使用哪个版本', '--', '缺少基线')
assert.equal(queue().needsHelp[0].ticketId, x.ticketId)
assert.equal(queue().needsHelp[0].reason, '使用哪个版本')
assert.equal(cli(R2, 'status').handoff.reviewQueue.length, 1)
console.log('讨论回看、私信隔离、空收件箱巡检、旧单排序、双总工分工与验收退回通过')
