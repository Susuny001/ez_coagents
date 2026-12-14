// Run only against a disposable local server. The fixture contains test-only
// [session, projectId, { Atlas: routerToken, F: workerToken }] for the provisioned project.
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { randomUUID, createHmac, randomBytes } from 'node:crypto'
const [session, pid, agents] = JSON.parse(readFileSync(process.argv[2], 'utf8'))
const host = 'http://127.0.0.1:8123'
async function api(path, body, token, fail = false, headers = {}) {
  const r = await fetch(host + path, {
    method: body ? 'POST' : 'GET',
    body: JSON.stringify(body),
    headers: {
      'Content-Type': 'application/json',
      'X-Project-Id': pid,
      ...(token ? { Authorization: 'Bearer ' + token } : { Cookie: 'st_session=' + session }),
      ...headers,
    },
  })
  const j = await r.json()
  assert.equal(r.ok && j.ok !== false, !fail, path + ' ' + (j.error ?? ''))
  return j
}
const web = (path, b, fail) => api('/__dsh_a2a/' + path, b, null, fail)
const agent = (name, path, b, fail) => api('/api/v1/agent/' + path, b, agents[name], fail)
const profile = (await web('judge')).config
assert.equal(profile.mode, 'flatbread')
assert.equal(profile.checks.length, 2)
const cfg = { q3: 200, q4: 350, autoPush: true, rotate: true }
const { token } = await web('judge-config', cfg)
assert(!(await web('judge')).config.seeds)
const t = await agent('Atlas', 'ticket-create', {
  member: 'F',
  scope: '固定两项',
  title: '双审查验证',
  judge: true,
  requestId: randomUUID(),
})
await agent('F', 'ack', { assignmentId: t.assignmentId })
const ticketId = t.ticketId
const ready = (fail) =>
  agent(
    'F',
    'report',
    {
      ticketId,
      state: 'ready',
      summary: '已验证',
      evidence: { method: '对比基线', test: '十局', evidence: 'results', next: '等待总工复核' },
    },
    fail,
  )
const { ticketId: root } = await agent('Atlas', 'ticket-create', {
  kind: 'goal',
  title: '总目标',
  scope: '两题',
  requestId: randomUUID(),
})
const { ticketId: stage } = await agent('Atlas', 'ticket-create', {
  kind: 'milestone',
  parentId: root,
  title: '第一阶段',
  scope: '十局',
  target: 300,
  question: 4,
  requestId: randomUUID(),
})
const prior = {}
for (const fail of [true, false]) {
  const revision = randomBytes(20).toString('hex')
  const { id } = await agent('Atlas', 'judge', { revision, ticketId })
  assert.equal((await web('judge', { revision })).id, id)
  for (const n of [3, 4]) {
    const { job } = await api('/api/v1/judge/claim', {}, token)
    assert(job.question === n && job.revision === revision)
    assert.equal(new Set(job.seeds).size, 10)
    if (prior[n]) assert.deepEqual(job.seeds, prior[n])
    prior[n] = job.seeds
    const rows = job.seeds.map((seed) => ({ seed, total: 10, eaten: 10, seconds: 1850 }))
    const finish = (results, bad) =>
      api('/api/v1/judge/finish', { id: job.id, claim: job.claim, results }, token, bad)
    await finish(rows.slice(0, 9), true)
    await finish([...rows].reverse(), true)
    await web('judge-manual', { id: job.id, pass: true }, true)
    if (fail && n === 4) rows[9].seconds = 3500
    assert.equal((await finish(rows)).status, fail && n === 4 ? 'failed' : 'passed')
    await finish(rows, true)
    assert(!JSON.stringify(await agent('Atlas', 'judge')).includes(String(job.seeds[0])))
    if (n === 3) {
      await ready(true)
      await agent('Atlas', 'deliver', { id }, true)
    }
  }
  const scores = (await web('judge')).scores
  const current = scores.find((s) => s.question === 4 && s.recent === 1)
  assert(current && current.passed === (fail ? 9 : 10) && current.complete === 10)
  const gate = {
    ticketId: stage,
    submit: true,
    summary: '阶段达标',
    evidence: {
      method: '局部优化',
      test: '固定十局',
      evidence: '审查记录',
      next: '进入下一阶段',
      run: id,
      revision,
    },
  }
  await agent('Atlas', 'goal-report', { ...gate, evidence: { ...gate.evidence, revision: '0'.repeat(40) } }, true)
  await agent('Atlas', 'goal-report', gate, fail)
  await ready(fail)
  await agent('Atlas', 'deliver', { id }, fail)
}
const repo = 'Susuny001/Unknown_Project'
const { secret, webhookUrl } = await api('/api/projects/' + pid + '/github', { repo })
const after = randomBytes(20).toString('hex')
const event = { ref: 'refs/heads/test', after, repository: { full_name: repo }, commits: [] }
const send = () =>
  api(webhookUrl, event, null, false, {
    'x-github-event': 'push',
    'x-github-delivery': randomUUID(),
    'x-hub-signature-256': 'sha256=' + createHmac('sha256', secret).update(JSON.stringify(event)).digest('hex'),
  })
await send()
await send()
const runs = (await web('judge')).jobs.filter((r) => r.revision === after)
assert.equal(runs.length, 1)
assert.equal(runs[0].checks.length, 2)
for (const n of [3, 4]) {
  const { job } = await api('/api/v1/judge/claim', {}, token)
  assert.equal(job.question, n)
  await api('/api/v1/judge/failed', { id: job.id, claim: job.claim }, token)
}
console.log('双审查、固定种子、严格阈值、交付拦截和签名 push 自动送审通过')
