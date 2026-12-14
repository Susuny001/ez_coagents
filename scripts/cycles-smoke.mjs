// Local disposable flatbread fixture, shared with dual-review-smoke.mjs.
import { readFileSync } from 'node:fs'
import { randomBytes, randomUUID, createHmac } from 'node:crypto'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
const [session, pid, agents] = JSON.parse(readFileSync(process.argv[2], 'utf8'))
const host = 'http://127.0.0.1:8123'
async function call(path, body, token, fail = false, headers = {}) {
  const res = await fetch(host + path, {
    method: body ? 'POST' : 'GET',
    headers: {
      'Content-Type': 'application/json',
      'X-Project-Id': pid,
      ...(token ? { Authorization: 'Bearer ' + token } : { Cookie: 'st_session=' + session }),
      ...headers,
    },
    body: JSON.stringify(body),
  })
  const r = await res.json()
  assert.equal(res.ok, !fail, path + ' ' + (r.error || ''))
  return r
}
const web = (path, b, fail) => call('/__dsh_a2a/' + path, b, null, fail)
const worker = (path, b) => call('/api/v1/agent/' + path, b, agents.F)
const cli = (...args) =>
  JSON.parse(
    execFileSync(process.execPath, ['cli/codex-agent.mjs', ...args], {
      env: { ...process.env, SUPERNET_TOKEN: agents.F, SUPERNET_URL: host },
    }),
  )
const plans = async () => (await web('superagent')).schedules
for (const s of await plans()) if (s.question && s.enabled) await web('schedule', { id: s.id, enabled: false })
const input = { requestId: randomUUID(), title: '每轮验证', scope: '核对提交和审查', router: 'Atlas', hours: 12 }
await web('schedule', { ...input, router: 'F' }, true)
await web('schedule', { ...input, hours: 0 }, true)
const [a, b] = await Promise.all([web('schedule', input), web('schedule', input)])
assert.equal(a.id, b.id)
const cycle = async (id) => (await plans()).find((s) => s.id === id)
const first = await cycle(a.id)
assert(first.ticket_id)
assert(Math.abs(Date.parse(first.next_at) - Date.now() - 43200000) < 30000)
await web('schedule', { id: first.id, enabled: false })
await web('schedule', { id: first.id, hours: 24 })
await web('schedule', { id: first.id, enabled: true })
assert.equal((await cycle(a.id)).ticket_id, first.ticket_id)
await web('recall', { ticketId: first.ticket_id, reason: '停止循环' })
assert.equal((await cycle(a.id)).enabled, false)
const { token } = await web('judge-config', {
  q3: 200.01 + Math.random(),
  q4: 350,
  autoPush: true,
  rotate: true,
  githubRunner: true,
})
const probe = async () => (await call('/api/v1/judge/probe', {}, token)).pending
assert(!(await probe()))
const plan = await web('schedule', { ...input, requestId: randomUUID(), title: '第三问 · 漏审补查', question: 3 })
assert.equal((await cycle(plan.id)).ticket_id, null)
await web('schedule', { ...input, requestId: randomUUID(), question: 3 }, true)
const { ticketId, assignmentId } = await web('ticket-create', {
  title: '核对提交',
  scope: '验证反馈',
  router: 'Atlas',
  member: 'F',
  requestId: randomUUID(),
})
await worker('ack', { assignmentId })
const revision = randomBytes(20).toString('hex')
const { secret, webhookUrl } = await call('/api/projects/' + pid + '/github', { repo: 'Susuny001/Unknown_Project' })
const push = {
  ref: 'refs/heads/work/' + ticketId + '/test',
  after: revision,
  repository: { full_name: 'Susuny001/Unknown_Project' },
  commits: [],
}
await call(webhookUrl, push, null, false, {
  'x-github-event': 'push',
  'x-github-delivery': randomUUID(),
  'x-hub-signature-256': 'sha256=' + createHmac('sha256', secret).update(JSON.stringify(push)).digest('hex'),
})
assert(await probe())
const job = cli('results', revision).jobs[0]
assert.equal(job.revision, revision)
assert.equal(job.tickets.length, 0)
assert(cli('status').reviews.find((r) => r.id === job.id)?.mine)
const restart = async () => {
  await web('schedule', { id: plan.id, enabled: false })
  await web('schedule', { id: plan.id, enabled: true })
}
await restart()
const ticket = (await cycle(plan.id)).ticket_id
assert(ticket)
for (const n of [3, 4]) {
  const { job: j } = await call('/api/v1/judge/claim', {}, token)
  assert.equal(j.question, n)
  const rows = j.seeds.map((seed) => ({ seed, total: 10, eaten: 10, seconds: n === 3 ? 2300 : 3100 }))
  await call('/api/v1/judge/finish', { id: j.id, claim: j.claim, results: rows }, token)
}
assert(!(await probe()))
await restart()
assert.equal((await cycle(plan.id)).ticket_id, ticket)
assert.match((await cycle(plan.id)).last_note, /待补审 0/)
const notices = (await worker('inbox')).messages.filter((m) => m.payload.runId === job.id)
assert.equal(notices.length, 2)
assert.equal(notices[0].payload.checks[0].failedRounds.length, 10)
await worker('inbox-read', { ids: notices.map((m) => m.id) })
const status = cli('status').reviews.find((r) => r.id === job.id)
assert(status.mine && status.checks[0].mean === 230 && status.checks[1].passed === 10)
const full = cli('results', revision, '--wait', '2')
assert(!full.pending && full.jobs[0].recipients.find((x) => x.name === 'F').read)
assert.equal(full.jobs[0].checks[0].results.length, 10)
const replay = await worker('judge', { revision, ticketId })
assert(replay.replayed && replay.feedback[0].passed === 0)
assert(!(await worker('inbox')).messages.some((m) => m.payload.runId === job.id))
const later = randomBytes(20).toString('hex')
await worker('report', {
  ticketId,
  state: 'progress',
  summary: '等待测试',
  evidence: { method: '复核', untested: '等待', next: '核对', revision: later },
})
await web('judge', { revision: later })
assert(cli('status').reviews.find((r) => r.revision === later).mine)
assert(cli('results', later).pending)
console.log('循环创建去重、空队列静默、漏审提醒、暂停恢复、签名推送订阅、逐局反馈与标读后接续通过')
