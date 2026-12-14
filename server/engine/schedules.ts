import type { Db, Tx } from '../db.js'
import type { Engine } from './engine.js'
import { lockTree } from './work.js'
import { algorithmRepo, submitReview } from './review.js'

export const scheduleList = `SELECT s.id,s.title,s.scope,s.hours,s.question,s.enabled,s.next_at,s.last_at,s.last_note,
 s.ticket_id,a.name AS router,(a.status='active' AND NOT m.suspended) AS available
 FROM ticket_schedules s JOIN agents a ON a.project_id=s.project_id AND a.id=s.router_id
 LEFT JOIN members m ON m.project_id=a.project_id AND m.agent_id=a.id
 WHERE s.project_id=$1 ORDER BY s.enabled DESC,s.next_at,s.id`

// One compact index for every version under the current rules, independent of UI pagination.
const indexed = `SELECT r.id,r.revision,c.question,c.status,
 (c.status IN ('queued','error','manual') OR (c.status='running' AND
   (c.claimed_at IS NULL OR c.claimed_at<now()-interval '1 hour'))) AS overdue
 FROM review_runs r JOIN review_profiles p ON p.project_id=r.project_id AND p.generation=r.generation
 JOIN review_checks c ON c.run_id=r.id WHERE r.project_id=$1`

export async function reviewIndex(db: Db, pid: string) {
  return db.query(indexed + ' ORDER BY r.created_at,c.position', [pid])
}

export async function patrol(db: Db, pid: string, router: string) {
  const [rows, plans] = await Promise.all([
    db.query(
      `SELECT question,status, count(*)::int AS count,count(*) FILTER(WHERE overdue)::int AS pending
      FROM (${indexed}) i GROUP BY question,status ORDER BY question,status`,
      [pid],
    ),
    db.query(
      `SELECT id,title,hours,next_at,ticket_id,last_at,last_note,question FROM (${scheduleList}) plans
        WHERE enabled AND router=$2`,
      [pid, router],
    ),
  ])
  return {
    schedules: plans,
    checks: rows,
    action:
      '按计划查 ticket。用 results 的 index 核对全部版本，再用 results 审查ID 查详情。排队和异常要跟进，未通过要分析。',
  }
}

type Plan = {
  id: string
  project_id: string
  router_id: string
  router: string
  owner: string
  title: string
  scope: string
  ticket_id: string | null
  hours: number
  question: number | null
  next_at: Date
  open: boolean
  available: boolean
  paused: boolean
}

// Only repair missing signed push deliveries. Do not re-enrol historical runs when rules change.
async function repairPushes(db: Db, pid: string) {
  const rows = await db.query<{ sha: string; ref: string }>(
    `SELECT DISTINCT g.payload->>'after' AS sha,g.payload->>'ref' AS ref
    FROM github_events g JOIN review_profiles p ON p.project_id=g.project_id
    JOIN projects pr ON pr.id=g.project_id
    WHERE g.project_id=$1 AND g.event='push' AND g.processed AND g.payload->>'ref' LIKE 'refs/heads/%'
      AND lower(g.payload->'repository'->>'full_name')=$2 AND p.mode='flatbread' AND p.auto_push
      AND (pr.settings->>'paused') IS DISTINCT FROM 'true'
      AND g.payload->>'after' ~ '^[a-f0-9]{40}$' AND g.payload->>'after' !~ '^0+$'
      AND NOT EXISTS(SELECT 1 FROM review_runs r WHERE r.project_id=g.project_id AND r.revision=g.payload->>'after')`,
    [pid, algorithmRepo],
  )
  for (const r of rows)
    await submitReview(db, pid, '定时巡检 · 历史推送补审', r.sha, undefined, 'webhook', undefined, r.ref)
}

async function tick(tx: Tx, engine: Engine, pid: string, id: string) {
  await lockTree(tx, pid)
  const [s] = (
    await tx.query<Plan>(
      `SELECT s.*,a.name AS router,u.name AS owner,
      (a.status='active' AND NOT m.suspended) AS available,
      (p.settings->>'paused'='true') AS paused,
      (t.id IS NOT NULL AND t.ended IS NULL AND t.mandate->>'kind'='goal' AND NOT(t.mandate ? 'trashed')) AS open
    FROM ticket_schedules s JOIN projects p ON s.project_id=p.id JOIN users u ON u.id=p.owner_id
    JOIN agents a ON a.id=s.router_id AND a.project_id=s.project_id AND a.role='router'
    LEFT JOIN members m ON m.agent_id=a.id AND m.project_id=a.project_id
    LEFT JOIN tickets t ON t.id=s.ticket_id AND t.project_id=s.project_id
    WHERE s.enabled AND s.project_id=$1 AND s.id=$2 AND s.next_at<=now() FOR UPDATE OF s SKIP LOCKED`,
      [pid, id],
    )
  ).rows
  if (!s || s.paused) return
  let ticket = s.ticket_id
  let note = '按时巡检，请在本单更新进展和证据。'
  let required = true
  if (s.question) {
    const checks = (
      await tx.query<{ id: string; revision: string; overdue: boolean; status: string }>(
        indexed + ' AND c.question=$2 ORDER BY r.created_at',
        [pid, s.question],
      )
    ).rows
    const pending = checks.filter((x) => x.overdue)
    required = pending.length > 0
    note = `第${s.question}问 · 共 ${checks.length} 个版本，已测 ${checks.filter((x) => ['passed', 'failed'].includes(x.status)).length}，待补审 ${pending.length}。`
    if (required)
      note +=
        '请立即组织人工复核。用 results 的 index 查全部，用 results 审查ID 查详情。优先 ' +
        pending
          .slice(0, 3)
          .map((x) => x.revision.slice(0, 10))
          .join('、') +
        '。'
  }
  if (required && !s.available) note = '总工不可用，请更换总工。' + note
  else if (required) {
    if (!s.open) {
      // Issue through the normal engine. Receipt, notification, ticket and clock commit together.
      const result = await engine.createTicket(
        pid,
        { id: 'schedule:' + id, role: 'human', name: s.owner },
        {
          kind: 'goal',
          strict: true,
          router: s.router,
          title: s.title,
          scope: s.scope,
          requestId: 'cycle-' + s.next_at.toISOString(),
        },
        { tx, notice: note },
      )
      if (!result.ok || !('ticketId' in result) || !result.ticketId)
        throw Error('error' in result ? String(result.error) : '循环工单发出失败')
      ticket = String(result.ticketId)
    } else {
      await tx.query(`INSERT INTO agent_messages(project_id,agent_id,kind,payload) VALUES($1,$2,'notice',$3)`, [
        pid,
        s.router_id,
        JSON.stringify({ ticketId: ticket, title: s.title, text: note, cycle: id }),
      ])
    }
    await tx.query(`INSERT INTO events(project_id,kind,payload) VALUES($1,'ticket.cycle',$2)`, [
      pid,
      JSON.stringify({ ticketId: ticket, summary: note, router: s.router }),
    ])
  }
  // Collapse missed intervals into one pass while retaining the original wall clock cadence.
  await tx.query(
    `UPDATE ticket_schedules SET last_at=now(),last_note=$2,ticket_id=$3,
    next_at=next_at+make_interval(hours=>hours*(1+floor(extract(epoch FROM (now()-next_at))/(hours*3600))::int))
    WHERE id=$1`,
    [id, note, ticket],
  )
  await tx.query('UPDATE projects SET version=version+1 WHERE id=$1', [pid])
}

export async function runSchedules(db: Db, engine: Engine, project?: string) {
  const due = await db.query<{ id: string; project_id: string; question: number | null }>(
    `SELECT s.id,s.project_id,s.question
    FROM ticket_schedules s JOIN projects p ON p.id=s.project_id WHERE s.enabled AND s.next_at<=now()
    AND (p.settings->>'paused') IS DISTINCT FROM 'true' AND ($1::uuid IS NULL OR s.project_id=$1)
    ORDER BY s.next_at LIMIT 100`,
    [project ?? null],
  )
  const repaired = new Set<string>()
  for (const { id, project_id: pid, question } of due) {
    try {
      if (question && !repaired.has(pid)) {
        repaired.add(pid)
        await repairPushes(db, pid).catch((err) => console.error('[schedule] 补送审失败', err.message))
      }
      await db.tx((tx) => tick(tx, engine, pid, id))
    } catch (err) {
      console.error('[schedule]', id, (err as Error).message)
      if (project) throw err
    }
  }
}
