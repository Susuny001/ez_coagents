import type { Db } from '../db.js'

// This service runs as one Node process on TRAE. These signals are hints only:
// no session, message or job is stored here. Missed signals are bounded by
// inbox timeouts and periodic reconciliation against the durable queues.
export class ChangeSignal {
  private listeners = new Set<() => void>()
  revision = 0

  notify() {
    this.revision++
    for (const fn of this.listeners) fn()
  }

  wait(revision: number, ms: number, signal: AbortSignal): Promise<void> {
    if (revision !== this.revision || signal.aborted || ms <= 0) return Promise.resolve()
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer)
        this.listeners.delete(done)
        signal.removeEventListener('abort', done)
        resolve()
      }
      const timer = setTimeout(done, ms)
      this.listeners.add(done)
      signal.addEventListener('abort', done, { once: true })
    })
  }
}

// Only actual queue changes matter. In particular, auth's last_seen_at and
// projects.version updates must not wake an idle watchdog.
export class Changes {
  readonly mail = new ChangeSignal()
  readonly jobs = new ChangeSignal()
  readonly reviews = new ChangeSignal()
  readonly hostedProbe = new EmptyProbe()

  committed(sql: string) {
    if (/\binsert\s+into\s+agent_messages\b/i.test(sql)) this.mail.notify()
    if (/\b(?:insert\s+into|update|delete\s+from)\s+(?:effects|threads|tickets|ticket_schedules)\b|\bupdate\s+projects\s+set\s+settings\b/i.test(sql))
      this.jobs.notify()
    if (/\b(?:insert\s+into|update|delete\s+from)\s+(?:review_checks|review_runs|review_profiles|review_links)\b/i.test(sql)
        && !/^\s*update\s+review_profiles\s+set\s+(?:github_seen|last_seen)\s*=/i.test(sql))
      this.reviews.notify()
  }
}

// This cache can only answer "no work". It never authenticates a request,
// grants a claim, caches a token, or suppresses a scheduled retry.
export class EmptyProbe {
  private revision = -1
  private expires = 0
  private project = ''
  private seen = 0

  remember(revision: number, project: string, now = Date.now()) {
    this.revision = revision
    this.project = project
    this.expires = now + 3_600_000
    this.seen = now
  }

  skip(revision: number, now = Date.now()) {
    if (this.revision !== revision || now >= this.expires) return false
    this.seen = now
    return true
  }

  lastSeen(project: string) {
    return this.project === project ? this.seen : 0
  }
}

// Keep the original PASS_INTERVAL_MS resolution for real work. When nothing
// is due the timer checks memory only, allowing Neon to suspend. Compute the
// delay on the DB clock to tolerate clock skew between TRAE and PostgreSQL.
export class PassClock {
  private next = 0
  private revision = -1
  constructor(private db: Db, private launchTimeoutMs: number) {}

  due(now = Date.now()) {
    return now >= this.next || this.revision !== this.db.changes.jobs.revision
  }

  async arm() {
    const revision = this.db.changes.jobs.revision
    const started = Date.now()
    const [row] = await this.db.query<{ ms: number | null }>(
      `SELECT extract(epoch FROM (min(due)-now()))::float8 * 1000 AS ms FROM (
        SELECT min(s.next_at) AS due FROM ticket_schedules s JOIN projects p ON p.id=s.project_id
          WHERE s.enabled AND p.settings->>'paused' IS DISTINCT FROM 'true'
        UNION ALL SELECT min(due_at) FROM effects WHERE state='waiting'
        UNION ALL SELECT min((t.state->'evaluating'->>'deadline')::timestamptz)
          FROM threads t JOIN projects p ON p.id=t.project_id
          WHERE t.state->'evaluating'->>'id' IS NOT NULL AND p.settings->>'paused' IS DISTINCT FROM 'true'
        UNION ALL SELECT now() WHERE EXISTS (
          SELECT 1 FROM threads t JOIN projects p ON p.id=t.project_id
          WHERE t.state->'evaluating'->>'id' IS NULL AND t.state->'queued'->0 IS NOT NULL
            AND t.meta->>'withdrawn' IS NULL AND p.settings->>'paused' IS DISTINCT FROM 'true'
            AND EXISTS (SELECT 1 FROM agents a WHERE a.project_id=p.id AND a.role='router' AND a.status='active'))
        UNION ALL SELECT min(t.updated_at) + ($1::bigint * interval '1 millisecond')
          FROM tickets t WHERE t.ended IS NULL AND t.assignments->-1->>'state'='pending'
            AND (t.assignments->-1->>'launches')::int < 4 AND EXISTS (
              SELECT 1 FROM effects e WHERE e.project_id=t.project_id AND e.kind='launch' AND e.state='done'
                AND e.payload->>'ticketId'=t.id AND e.payload->>'assignmentId'=t.assignments->-1->>'id')
      ) clocks`, [this.launchTimeoutMs],
    )
    this.next = started + Math.max(0, Math.min(row.ms ?? 3_600_000, 3_600_000))
    this.revision = revision
  }
}
