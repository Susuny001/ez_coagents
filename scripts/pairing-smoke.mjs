import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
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

import { mkdtempSync, statSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
const home = () => mkdtempSync(join(tmpdir(), 'pair-test-'))
const first = home(),
  second = home()
const register = async (name) =>
  (await call('/api/auth/register', { name, email: randomUUID() + '@test.dev', password: randomUUID() })).token
user = await register('一号')
const owner = user
pid = (await call('/api/projects', { name: '续接实验' })).projectId
const path = '/api/projects/' + pid + '/agents'
const old = await call(path, { name: '旧 A', role: 'worker' })
const router = await call(path, { name: '总工', role: 'router' })
const b = await call(path, { name: 'B', role: 'worker', pair: true })
assert(!b.token)
const ticket = await agent(router.token, 'ticket-create', {
  member: '旧 A',
  title: '继续搜索',
  scope: '记录证据',
  requestId: 'pair-smoke',
})
await agent(old.token, 'ack', { assignmentId: ticket.assignmentId })
await agent(old.token, 'state', { blob: '原有进度' })
await agent(router.token, 'messages', { to: '旧 A', text: '未读' })
const cli = (dir, args, fail = false) => {
  const env = { ...process.env, HOME: dir, SUPERNET_URL: host, SUPERNET_TOKEN: router.token }
  const r = spawnSync(process.execPath, ['cli/codex-agent.mjs', ...args.split(' ')], { encoding: 'utf8', env })
  assert(!/s(?:at|dp)_[A-Za-z0-9_-]{32}/.test(r.stdout + r.stderr))
  assert.equal(r.status === 0, !fail, args + ' ' + r.stderr.slice(-200))
  return fail ? r.stderr : JSON.parse(r.stdout)
}
const pair = (dir, name, member) =>
  cli(dir, 'pair --site ' + host + ' --as ' + name + (member ? ' --agent ' + member.agentId : ''))
const confirm = (member, code, fail = false, cancel = false) =>
  call(path + '/' + member.agentId + '/pair', { code, cancel }, null, fail)
try {
  const aReq = pair(first, 'A', old)
  const bReq = pair(first, 'B', b)
  assert.equal(aReq.status, 'waiting')
  assert.equal(pair(first, 'A', old).code, aReq.code)
  assert.equal(statSync(join(first, '.config/ez-coagents/A.json')).mode & 0o777, 0o600)
  assert.equal(cli(first, 'connect --as A').status, 'waiting')
  cli(first, 'inbox --as A', true)
  cli(first, 'inbox --as Missing', true)
  assert.deepEqual(cli(first, 'profiles').profiles.sort(), ['A', 'B'])
  await agent(aReq.code, 'doctor', undefined, true)
  await confirm(b, aReq.code, true)
  const inv = await call('/api/projects/' + pid + '/invites', { kind: 'human' })
  const other = await register('二号')
  user = other
  await call('/api/invites/' + inv.code + '/join', {})
  assert((await call(path)).agents.every((m) => !m.requests.length))
  await confirm(old, aReq.code, true)
  user = owner
  assert.equal((await call(path)).agents.find((m) => m.id === old.agentId).requests[0].code, aReq.code)
  await confirm(old, aReq.code)
  await confirm(old, aReq.code, true)
  assert.equal((await agent(old.token, 'doctor')).agent, '旧 A')
  const connected = cli(first, 'connect --as A')
  assert.equal(connected.you.name, '旧 A')
  assert.equal(connected.state.blob, '原有进度')
  assert(connected.inbox.some((m) => m.payload.text === '未读'))
  assert(connected.tickets.some((t) => t.id === ticket.ticketId && t.mine))
  await agent(old.token, 'doctor', undefined, true)
  assert.equal(cli(first, 'connect --as A').you.name, '旧 A')
  assert.equal(pair(first, 'A', old).you.name, '旧 A')
  await confirm(b, bReq.code)
  assert.equal(cli(first, 'connect --as B').you.name, 'B')
  cli(first, 'report ' + ticket.ticketId + ' progress --as A -- 继续执行')
  cli(first, 'report ' + ticket.ticketId + ' progress --as B -- 不允许', true)
  assert.equal((await agent(router.token, 'doctor')).agent, '总工')
  console.log('原成员、断点、消息和已认领派工保留，A、B 与父代理身份分开，重复配对及权限检查通过')
  const next = pair(second, 'A')
  await confirm(old, next.code)
  await confirm(old, next.code, false, true)
  cli(second, 'connect --as A', true)
  assert.equal(cli(first, 'doctor --as A').agent, '旧 A')
  const retry = pair(second, 'A')
  await confirm(old, retry.code)
  assert.equal(cli(second, 'connect --as A').state.blob, '原有进度')
  cli(first, 'doctor --as A', true)
  assert.equal(cli(first, 'doctor --as B').agent, 'B')
  const pending = pair(first, 'other', old)
  await confirm(old, pending.code)
  await call(path + '/' + old.agentId + '/revoke', {})
  cli(first, 'connect --as other', true)
  cli(second, 'doctor --as A', true)
  assert.equal(cli(first, 'connect --as B').you.name, 'B')
  const restorePath = path + '/' + old.agentId + '/restore'
  user = other
  await call(restorePath, {}, null, true)
  user = owner
  assert.equal((await call(restorePath, {})).agentId, old.agentId)
  await call(restorePath, {}, null, true)
  await confirm(old, pending.code, true)
  cli(first, 'connect --as other', true)
  cli(second, 'doctor --as A', true)
  await agent(old.token, 'doctor', undefined, true)
  const restored = pair(first, 'A', old)
  await confirm(old, restored.code)
  const resumed = cli(first, 'connect --as A')
  assert.equal(resumed.state.blob, '原有进度')
  assert(resumed.tickets.some((t) => t.id === ticket.ticketId && t.mine))
  console.log('换电脑、手动配对、取消、停用、负责人恢复和旧登录失效检查通过')
} finally {
  for (const dir of [first, second]) rmSync(dir, { recursive: true, force: true })
}
