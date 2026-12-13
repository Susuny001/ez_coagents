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
const req = await action('request', { text: '优化搜索', router: 'Dot' })
assert.equal((await inbox(A, 'candidate')).length, 0)
const card = (await inbox(B, 'candidate'))[0]
assert.equal(card.payload.thread, req.thread)
await action('reroute', { thread: req.thread, router: 'Atlas' })
assert.equal((await inbox(B, 'candidate')).length, 0)
assert.equal((await inbox(A, 'candidate')).length, 1)
await action('withdraw', { thread: req.thread })
assert.equal((await inbox(A, 'candidate')).length, 0)
console.log('定向总工、改派和撤回通过')
const create = { member: 'F', title: '总体搜索', scope: '优化耗时', requestId: 'root' }
const [one, two] = await Promise.all([agent(B, 'ticket-create', create), agent(B, 'ticket-create', create)])
assert.equal(one.ticketId, two.ticketId)
assert(one.assignmentId && one.threadId && one.triggerId)
await agent(B, 'ticket-create', { ...create, title: '不同内容' }, true)
await agent(F, 'ticket-create', create, true)
assert.equal((await inbox(F, 'assignment')).length, 1)
const trace = { ticketId: one.ticketId, type: 'tool', durationMs: 83, summary: '验证编译输出' }
await agent(F, 'trace', trace, true)
await agent(F, 'ack', { assignmentId: one.assignmentId })
await agent(A, 'trace', trace, true)
await agent(G, 'trace', trace, true)
await agent(F, 'trace', { ...trace, durationMs: -3 }, true)
cli(F, 'trace', one.ticketId, 'tool', '--ms', '83', '--failed', '--', trace.summary)
const log = (await web('timeline')).events.find((e) => e.kind === 'trace.tool')
assert(log.payload.failed && log.payload.actor === 'F' && log.payload.durationMs === 83)
const child = { ...create, parentId: one.ticketId, member: 'G', requestId: 'child' }
await agent(F, 'ticket-create', child, true)
await web('profile', { name: 'G', manager: 'F', title: '算法优化', prompt: '逐局核对' })
await web('profile', { name: 'F', manager: 'G', title: '', prompt: '' }, true)
const sub = cli(
  F,
  'ticket-create',
  '--member',
  'G',
  '--title',
  '子问题',
  '--scope',
  '独立优化',
  '--parent',
  one.ticketId,
  '--request-id',
  'sub',
)
assert.equal(sub.assignee, 'G')
await agent(F, 'report', { ticketId: one.ticketId, state: 'ready', summary: '提前提交' }, true)
cli(F, 'report', one.ticketId, 'progress', '--progress', '42', '--', '已完成推导')
assert.equal((await web('superagent')).tickets.find((t) => t.id === one.ticketId).progress, 42)
assert(cli(G, 'connect').instructions.includes('逐局核对'))
console.log('幂等派单、角色隔离、层级拆分和进度通过')
const dm = await web('messages', { to: 'Dot', text: '秘密目标' })
assert(!JSON.stringify(await web('superagent')).includes('秘密目标'))
assert.equal((await agent(A, 'messages')).messages.length, 0)
assert.equal((await inbox(B, 'dm'))[0].payload.messageId, dm.messageId)
await agent(F, 'messages', { replyTo: dm.messageId, text: '冒充回复' }, true)
cli(B, 'reply', String(dm.messageId), '--', '已收到')
assert.equal((await inbox(B, 'dm')).length, 0)
assert(!JSON.stringify(await web('timeline')).includes('秘密目标'))
assert.equal((await web('unread')).unread[0].n, 1)
assert.equal((await web('messages?peer=Dot')).messages.length, 2)
await web('messages', { ticketId: one.ticketId, text: '工单内追问' })
assert.equal((await inbox(F, 'comment')).length, 1)
await agent(A, 'recall', { ticketId: one.ticketId }, true)
cli(B, 'recall', one.ticketId, '--', '取消')
assert((await web('superagent')).tickets.every((t) => t.ended.outcome === 'stopped'))
console.log('私信、回复、未读、工单评论与父子撤回通过')
assert.equal((await web('judge')).config, null)
await web('judge-config', { q3: 200, q4: 350, rotate: true }, true)
await web('judge-config', { items: ['验证兼容性', '复查交付文件'] })
assert.equal((await web('judge')).config.mode, 'manual')
const guarded = await action('request', { text: '十局验收', router: 'Dot' })
const guardedCard = (await inbox(B, 'candidate')).find((c) => c.payload.thread === guarded.thread)
const decision = cli(B, 'decide', guardedCard.payload.triggerIds[0], '--member', 'G', '--judge')
assert((await web('superagent')).tickets.find((t) => t.id === decision.ticketId).judge)
const jobTicket = await web('ticket-create', { ...create, judge: true, requestId: 'judge' })
const ticketId = jobTicket.ticketId
await agent(F, 'ack', { assignmentId: jobTicket.assignmentId })
const ready = (fail) => agent(F, 'report', { ticketId, state: 'ready', summary: '交付' }, fail)
await ready(true)

const revision = '5'.repeat(40)
await agent(G, 'judge', { revision, ticketId }, true)
await agent(B, 'judge', { revision, ticketId }, true)
const { id } = cli(A, 'review', revision, ticketId)
assert.equal((await web('judge', { ticketId, revision })).id, id)
const [first, next] = (await agent(F, 'judge')).jobs[0].checks
await agent(F, 'deliver', { id }, true)
await agent(B, 'deliver', { id }, true)
await web('judge-manual', { id: first.id, pass: true })
await ready(true)
await web('judge-manual', { id: next.id, pass: true })
await ready(false)
assert.equal(cli(A, 'deliver', id).revision, revision)
await web('judge-config', { items: ['重新验证兼容性'] })
await ready(true)
await agent(B, 'deliver', { id }, true)
const again = cli(A, 'review', revision, ticketId)
assert.notEqual(again.id, id)
const check = (await web('judge')).jobs[0].checks[0]
await web('judge-manual', { id: check.id, pass: false })
await ready(true)
console.log('项目隔离、独立清单、版本更新和交付门禁通过')
