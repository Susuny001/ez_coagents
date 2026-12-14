import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { Changes, PassClock } from '../dist/engine/wake.js'

test('idle passes stay local; jobs wake on commit, deadline, and reconciliation', async () => {
  let reads = 0
  let due = null
  const db = { changes: new Changes(), query: async () => { reads++; return [{ ms: due }] } }
  const clock = new PassClock(db, 900000)
  assert(clock.due())
  await clock.arm()
  const now = Date.now()
  for (let minute = 1; minute < 60; minute++) {
    db.changes.committed('UPDATE agents SET last_seen_at=now()')
    db.changes.committed('UPDATE projects SET version=version+1')
    assert(!clock.due(now + minute * 60000))
  }
  assert.equal(reads, 1)
  assert(clock.due(now + 3600000))
  for (const sql of ['INSERT INTO ticket_schedules', 'UPDATE threads SET state', 'INSERT INTO effects',
                     'UPDATE tickets SET assignments', 'UPDATE projects SET settings']) {
    db.changes.committed(sql)
    assert(clock.due())
    await clock.arm()
  }
  due = 25000
  await clock.arm()
  assert(!clock.due(Date.now() + 1000))
  assert(clock.due(Date.now() + 25000))
  db.query = async () => {
    db.changes.committed('UPDATE ticket_schedules SET next_at')
    return [{ ms: null }]
  }
  await clock.arm()
  assert(clock.due(), 'a commit during the final read must not be swallowed')
})

test('inbox signal covers the read/listen race and releases every waiter on commit or disconnect', async () => {
  const changes = new Changes()
  const abort = new AbortController()
  const rev = changes.mail.revision
  const listen = () => changes.mail.wait(rev, 5000, abort.signal)
  const a = listen(), b = listen()
  changes.committed('INSERT INTO agent_messages(project_id, agent_id, kind, payload)')
  await Promise.race([
    Promise.all([a, b, listen()]),
    delay(300, false, { ref: false }).then(() => assert.fail('missed committed mail')),
  ])
  const cancelled = changes.mail.wait(changes.mail.revision, 5000, abort.signal)
  abort.abort()
  await cancelled
})

test('empty hosted probes expire, and new review work invalidates the negative result', () => {
  const { hostedProbe, reviews } = new Changes()
  assert.equal(hostedProbe.skip(reviews.revision), false)
  hostedProbe.remember(reviews.revision, 'first', 100)
  assert(hostedProbe.skip(reviews.revision, 600100))
  assert.equal(hostedProbe.lastSeen('second'), 0)
  assert.equal(hostedProbe.lastSeen('first'), 600100)
  assert.equal(hostedProbe.skip(reviews.revision, 3600100), false)
  const changes = new Changes()
  for (const sql of ['INSERT INTO review_checks', 'UPDATE review_profiles SET generation', 'UPDATE review_checks SET status']) {
    changes.hostedProbe.remember(changes.reviews.revision, 'first')
    changes.committed(sql)
    assert.equal(changes.hostedProbe.skip(changes.reviews.revision), false)
  }
})
