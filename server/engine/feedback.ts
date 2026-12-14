import type { Db, Tx } from '../db.js'

// A short digest can travel with status or an inbox notification. Never include maps, seeds or credentials.
type Round = { round: number; pass: boolean; eaten: number; total: number; mean: number }
type Check = {
  title: string
  status: string
  results?: Round[]
  threshold?: number
  finishedAt?: string
  question?: number
  finished_at?: string
}
export function digest(c: Check) {
  const rows = Array.isArray(c.results) ? c.results : []
  const base = {
    title: c.title,
    threshold: c.threshold,
    status: c.status,
    question: c.question,
    finishedAt: c.finished_at ?? c.finishedAt,
  }
  if (!rows.length) return base
  const worst = rows.reduce((x, y) => (x.mean > y.mean ? x : y))
  return {
    ...base,
    threshold: Number(c.threshold),
    passed: rows.filter((r) => r.pass).length,
    rounds: rows.length,
    failedRounds: rows.filter((r) => !r.pass).map((r) => r.round),
    complete: rows.every((r) => r.eaten === r.total),
    mean: rows.every((r) => r.eaten === r.total)
      ? Number((rows.reduce((sum, r) => sum + r.mean, 0) / rows.length).toFixed(2))
      : null,
    worst: {
      round: worst.round,
      secondsPerItem: Number(worst.mean.toFixed(2)),
      eaten: worst.eaten,
      total: worst.total,
    },
  }
}

// Return current results even after the notification has been read or the agent has reconnected.
export async function feedback(db: Db, pid: string, agent: string) {
  const rows = await db.query<{ id: string; revision: string; author: string; mine: boolean; checks: Check[] }>(
    `
   WITH recent AS (
    SELECT r.id,r.revision,r.author,r.created_at,
      (w.agent_id IS NOT NULL OR EXISTS(SELECT 1 FROM review_links l JOIN tickets t ON t.id=l.ticket_id
       WHERE l.run_id=r.id AND t.project_id=$1 AND t.assignments->-1->>'agentId'=$2::text)) AS mine
    FROM review_runs r JOIN review_profiles p ON p.project_id=r.project_id AND p.generation=r.generation
    LEFT JOIN review_watchers w ON w.project_id=r.project_id AND w.agent_id=$2::uuid AND w.revision=r.revision
    WHERE r.project_id=$1
   ), picked AS (
    (SELECT * FROM recent ORDER BY created_at DESC LIMIT 3)
    UNION (SELECT * FROM recent WHERE mine ORDER BY created_at DESC LIMIT 5)
    UNION (SELECT r.* FROM recent r JOIN review_checks c ON c.run_id=r.id WHERE c.finished_at IS NOT NULL
       ORDER BY c.finished_at DESC LIMIT 4)
   )
   SELECT r.*, (SELECT jsonb_agg(jsonb_build_object('title',c.title,'status',c.status,'results',c.results,
    'question',c.question,'threshold',c.threshold,'finished_at',c.finished_at) ORDER BY position)
    FROM review_checks c WHERE c.run_id=r.id) AS checks FROM picked r ORDER BY mine DESC,created_at DESC`,
    [pid, agent],
  )
  return rows.map((r) => ({ ...r, checks: r.checks.map(digest), details: 'results ' + r.id }))
}

export async function follow(tx: Tx, pid: string, agent: string, revision: string, ticket?: string) {
  // Same lock as submission, to see the initial run if a concurrent webhook is about to commit.
  const [p] = (await tx.query('SELECT generation FROM review_profiles WHERE project_id=$1 FOR UPDATE', [pid])).rows
  if (!p) return
  const watch = await tx.query(
    `INSERT INTO review_watchers(project_id,agent_id,revision,ticket_id)
   SELECT project_id,id,$3,$4 FROM agents WHERE project_id=$1 AND id=$2 AND status='active'
   ON CONFLICT(project_id,agent_id,revision) DO UPDATE SET ticket_id=excluded.ticket_id
   WHERE review_watchers.ticket_id IS NULL AND excluded.ticket_id IS NOT NULL RETURNING agent_id`,
    [pid, agent, revision, ticket ?? null],
  )
  if (!watch.rowCount) return
  const [run] = (
    await tx.query(
      `SELECT r.id FROM review_runs r WHERE r.project_id=$1 AND r.generation=$2 AND r.revision=$3
    AND EXISTS(SELECT 1 FROM review_checks c WHERE c.run_id=r.id AND c.finished_at IS NOT NULL)`,
      [pid, p.generation, revision],
    )
  ).rows
  if (run)
    await tx.query(
      `INSERT INTO agent_messages(project_id,agent_id,kind,payload)
    SELECT $1,$2,'notice',$3 WHERE NOT EXISTS(SELECT 1 FROM agent_messages
      WHERE project_id=$1 AND agent_id=$2 AND kind='notice' AND payload->>'runId'=$4)`,
      [
        pid,
        agent,
        JSON.stringify({
          runId: run.id,
          revision,
          ticketId: ticket,
          text: '该提交已有反馈，立即查 results ' + run.id,
        }),
        run.id,
      ],
    )
}
