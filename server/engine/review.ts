import { digest, follow } from './feedback.js'
import { randomInt } from 'node:crypto'
import type { Db, Tx } from '../db.js'

export const algorithmRepo = 'susuny001/unknown_project'
export const algorithmChecks = (q3: number, q4: number) => [
  { title: '第三问', question: 3, threshold: q3 },
  { title: '第四问', question: 4, threshold: q4 },
]
function seeds() {
  const values = new Set<number>()
  while (values.size < 10) values.add(randomInt(1, 2 ** 46))
  return [...values]
}

// Bind the adapter once, to a single project. A similarly named project or a repository
// binding on another owner's account must never acquire the judge by itself.
export async function provisionReview(db: Db) {
  const id = process.env.FLATBREAD_PROJECT_ID?.trim() || null
  await db.query(
    `INSERT INTO review_profiles(project_id,mode,checks,seeds,auto_push)
   SELECT p.id,'flatbread',$2::jsonb,$3::jsonb,true FROM projects p JOIN users u ON u.id=p.owner_id
   LEFT JOIN github_hooks h ON h.project_id=p.id
   WHERE NOT EXISTS (SELECT 1 FROM review_profiles WHERE mode='flatbread')
    AND (p.id::text=$1 OR ($1 IS NULL
      AND regexp_replace(p.name,'[[:space:]、，,·_／/和与-]','','g')='烧饼搜索第三问第四问'
      AND (lower(trim(u.name)) IN ('susuny','susuny001') OR lower(split_part(u.email,'@',1)) IN ('susuny','susuny001')
           OR lower(h.repo)=$4)))
   ORDER BY p.created_at LIMIT 1 ON CONFLICT DO NOTHING`,
    [id, JSON.stringify(algorithmChecks(200, 350)), JSON.stringify({ 3: seeds(), 4: seeds() }), algorithmRepo],
  )
}

export type Rule = { title: string; question?: number; threshold?: number }
export async function submitReview(
  db: Db,
  pid: string,
  author: string,
  revision: string,
  ticketId?: string,
  source: 'human' | 'worker' | 'router' | 'webhook' = 'human',
  agentId?: string,
  ref?: string,
) {
  const webhook = source === 'webhook'
  if (typeof revision !== 'string' || !/^[0-9a-f]{40}$/.test(revision) || /^0+$/.test(revision))
    return { ok: false, error: '请使用完整的 40 位 Git 提交 SHA' }
  return db.tx(async (tx) => {
    if (ticketId) {
      const ticket = await tx.query(
        `SELECT id FROM tickets WHERE project_id=$1 AND id=$2 AND ended IS NULL
      AND ($3='human' OR ($3='router' AND (mandate->>'router' IS NULL OR mandate->>'router'=$4))
      OR ($3='worker' AND NOT (mandate ? 'kind') AND assignments->-1->>'state' IN ('pending','running') AND assignments->-1->>'member'=$4)) FOR UPDATE`,
        [pid, ticketId, source, author],
      )
      if (!ticket.rowCount) return { ok: false, error: '只能关联本项目内自己负责的未结束工单' }
    }
    const p = (
      await tx.query(
        'SELECT mode,generation,checks,auto_push FROM review_profiles WHERE project_id=$1 FOR UPDATE',
        [pid],
      )
    ).rows[0]
    if (!p || (webhook && !(p.auto_push && p.mode === 'flatbread')))
      return { ok: false, error: '该项目尚未设置审查规则或未启用自动审查' }
    let run = (
      await tx.query('SELECT id FROM review_runs WHERE project_id=$1 AND generation=$2 AND revision=$3', [
        pid,
        p.generation,
        revision,
      ])
    ).rows[0]
    const replayed = !!run
    if (!run) {
      run = (
        await tx.query(
          'INSERT INTO review_runs(project_id,generation,revision,author) VALUES ($1,$2,$3,$4) RETURNING id',
          [pid, p.generation, revision, author],
        )
      ).rows[0]
      for (const [i, c] of (p.checks as Rule[]).entries()) {
        await tx.query(
          `INSERT INTO review_checks(run_id,position,title,question,threshold,status)
         VALUES ($1,$2,$3,$4,$5,$6)`,
          [run.id, i, c.title, c.question, c.threshold, c.question ? 'queued' : 'manual'],
        )
      }
    } else if (!webhook) {
      await tx.query(
        "UPDATE review_checks SET status='queued',finished_at=NULL WHERE run_id=$1 AND status='error'",
        [run.id],
      )
    }
    // A branch may include exactly one complete ticket ID. Subscribe that assignee without
    // changing the version the owner selected as the binding delivery gate.
    const ids = webhook ? [...new Set(ref?.toLowerCase().match(/\bt-[0-9a-f]{12}\b/g))] : []
    if (ids.length === 1) {
      const [worker] = (
        await tx.query<{ id: string; agent: string }>(
          `SELECT t.id,t.assignments->-1->>'agentId' AS agent
       FROM tickets t WHERE t.project_id=$1 AND t.id=$2 AND t.ended IS NULL AND NOT (t.mandate ? 'kind')
       AND t.assignments->-1->>'state' IN ('pending','running')`,
          [pid, 'T-' + ids[0].slice(2)],
        )
      ).rows
      if (worker?.agent) await follow(tx, pid, worker.agent, revision, worker.id)
    }
    if (agentId && (source === 'worker' || source === 'router')) await follow(tx, pid, agentId, revision, ticketId)
    if (ticketId) {
      const updated = await tx.query(
        `INSERT INTO review_links(ticket_id,run_id) VALUES ($1,$2)
       ON CONFLICT(ticket_id) DO UPDATE SET run_id=excluded.run_id WHERE review_links.run_id<>excluded.run_id`,
        [ticketId, run.id],
      )
      if (updated.rowCount) {
        await tx.query(
          `UPDATE tickets SET latest_report=CASE WHEN latest_report->>'state'='ready' THEN NULL ELSE latest_report END,
           mandate=CASE WHEN mandate ? 'requirementCheck' AND NOT EXISTS (
             SELECT 1 FROM jsonb_each(mandate->'requirementCheck'->'results') r WHERE r.value->>'decision'='conflict')
             THEN mandate-'requirementCheck' ELSE mandate END,updated_at=now() WHERE id=$1`,
          [ticketId],
        )
        await tx.query("INSERT INTO events(project_id,kind,payload) VALUES ($1,'review.created',$2)", [
          pid,
          JSON.stringify({ ticketId, revision, summary: '已送审 ' + revision.slice(0, 10) }),
        ])
      }
    }
    await tx.query('UPDATE projects SET version=version+1 WHERE id=$1', [pid])
    const checks = (
      await tx.query<Parameters<typeof digest>[0]>(
        'SELECT title,status,question,threshold,results,finished_at FROM review_checks WHERE run_id=$1 ORDER BY position',
        [run.id],
      )
    ).rows.map(digest)
    return {
      ok: true,
      id: run.id,
      revision,
      replayed,
      checks: p.checks,
      feedback: checks,
      details: 'results ' + run.id,
    }
  })
}

export async function notifyReview(
  tx: Tx,
  pid: string,
  runId: unknown,
  title: unknown,
  status: string,
  summary: string,
) {
  const row = (
    await tx.query('SELECT revision,author FROM review_runs WHERE project_id=$1 AND id=$2', [pid, runId])
  ).rows[0]
  const checks = (
    await tx.query<Parameters<typeof digest>[0]>(
      'SELECT title,status,question,threshold,results,finished_at FROM review_checks WHERE run_id=$1 ORDER BY position',
      [runId],
    )
  ).rows.map(digest)
  const payload = {
    runId,
    checks,
    author: row.author,
    text:
      String(row.revision).slice(0, 10) +
      ' · ' +
      String(title) +
      ' · ' +
      summary +
      '。查 results ' +
      runId +
      ' 核对逐局结果。',
    revision: row.revision,
    status,
    summary: String(title) + ' · ' + summary,
    failed: ['failed', 'error'].includes(status),
  }
  await tx.query(
    `INSERT INTO events(project_id,kind,payload)
   SELECT $1,'judge.finished',$2::jsonb||jsonb_build_object('ticketId',ticket_id) FROM review_links WHERE run_id=$3`,
    [pid, JSON.stringify(payload), runId],
  )
  await tx.query(
    `INSERT INTO agent_messages(project_id,agent_id,kind,payload)
   SELECT a.project_id,a.id,'notice',$2::jsonb || jsonb_build_object('ticketId',w.ticket_id) FROM agents a
   JOIN members m ON m.agent_id=a.id AND m.project_id=a.project_id AND NOT m.suspended
   LEFT JOIN review_watchers w ON w.agent_id=a.id AND w.project_id=a.project_id AND w.revision=$4
   WHERE a.project_id=$1 AND a.status='active'
   AND (a.role='router' OR (a.role='worker' AND w.agent_id IS NOT NULL) OR EXISTS(SELECT 1 FROM review_links l JOIN tickets t ON l.ticket_id=t.id
      WHERE l.run_id=$3 AND NOT (t.mandate ? 'kind') AND t.assignments->-1->>'state'<>'ended' AND a.id::text=t.assignments->-1->>'agentId'))`,
    [pid, JSON.stringify(payload), runId, row.revision],
  )
  await tx.query('UPDATE projects SET version=version+1 WHERE id=$1', [pid])
}
