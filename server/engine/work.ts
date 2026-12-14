import type { Db, Tx } from '../db.js'
import type { TicketRow, Evidence } from './types.js'

export type Operator = { name: string; role: string; id: string; owner?: boolean }
export type TaskChange = {
  action: 'edit' | 'trash' | 'restore' | 'move' | 'handover' | 'convert'
  kind?: 'goal' | 'milestone'
  judge?: boolean
  question?: number
  target?: number
  ids: string[]
  parentId?: string
  title?: string
  scope?: string
  router?: string
  note?: string
}

// Serialise changes to topology so competing moves cannot introduce a cycle.
export async function lockTree(tx: Tx, pid: string) {
  await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['tree:' + pid])
}

export async function stageBlock(tx: Tx, pid: string, id: string) {
  const row = (
    await tx.query(
      `WITH RECURSIVE chain AS (
   SELECT id,mandate FROM tickets WHERE project_id=$1 AND id=$2
   UNION SELECT t.id,t.mandate FROM tickets t JOIN chain c ON c.mandate->>'parentId'=t.id WHERE t.project_id=$1
 ) SELECT s.title FROM chain m JOIN tickets s ON s.mandate->>'parentId'=m.mandate->>'parentId'
 WHERE s.project_id=$1 AND m.mandate->>'kind'='milestone' AND s.mandate->>'kind'='milestone'
 AND NOT(s.mandate ? 'trashed') AND (s.mandate->>'step')::int < (m.mandate->>'step')::int
 AND coalesce(s.ended->>'outcome','') NOT IN ('approved','merged') ORDER BY (s.mandate->>'step')::int LIMIT 1`,
      [pid, id],
    )
  ).rows[0]
  return row ? '请先完成前一阶段「' + row.title + '」' : null
}

export function validateEvidence(v: Evidence | undefined, required: boolean) {
  if (!v && !required) return null
  if (
    !v ||
    ![v.method, v.next].every((t) => typeof t === 'string' && t.trim()) ||
    [v.method, v.next, v.test, v.evidence, v.untested, v.unit, v.run].some(
      (t) => t !== undefined && (typeof t !== 'string' || t.length > 2000),
    )
  )
    return '请写明具体做法 --method 和下一步 --next'
  if (v.untested?.trim()) {
    if (required || v.before !== undefined || v.after !== undefined || v.test || v.run)
      return '未测试只能上报进展或阻塞，不能填成绩或交付'
  } else if (!v.test?.trim() || !v.evidence?.trim())
    return '请使用 --test 说明测试及结论，--evidence 提供可复核的路径、提交或链接'
  if (v.before !== undefined || v.after !== undefined) {
    if (
      !Number.isFinite(v.before) ||
      !Number.isFinite(v.after) ||
      !v.unit?.trim() ||
      !['lower', 'higher'].includes(v.direction || '')
    )
      return '对比须包含 --before、--after、--unit 和 --direction lower 或 higher'
  }
  if (v.revision !== undefined && (typeof v.revision !== 'string' || !/^[a-f0-9]{40}$/.test(v.revision)))
    return '请填写完整提交号'
  return null
}

// A stage threshold is per round and checks real scores, even if the final target is stricter.
export async function verifyRun(tx: Tx, t: TicketRow, v?: Evidence, checkTarget = true) {
  const { question, target } = t.mandate
  if (!v?.run && !target) return null
  const row = (
    await tx.query(
      `SELECT r.revision, c.results FROM review_runs r
   JOIN review_profiles p ON p.project_id=r.project_id AND p.generation=r.generation
   JOIN review_checks c ON c.run_id=r.id
   WHERE r.project_id=$1 AND r.id::text=$2 AND ($3::int IS NULL OR c.question=$3)
   AND c.status IN ('passed','failed') LIMIT 1`,
      [t.project_id, v?.run, question ?? null],
    )
  ).rows[0]
  if (!row || !v) return '需要本项目当前规则下已完成的审查记录 --run 审查ID'
  if (v.revision && v.revision !== row.revision) return '审查与提交号不匹配'
  v.revision = String(row.revision)
  if (target && checkTarget) {
    const scores = row.results as Array<{ eaten: number; total: number; mean: number }>
    if (
      !Array.isArray(scores) ||
      scores.length !== 10 ||
      !scores.every((r) => r.eaten === r.total && r.mean <= target)
    )
      return '该题须十局全吃完，每局平均耗时均 ≤ ' + target + ' 秒/枚'
  }
  return null
}

export async function scoreSummary(db: Db, pid: string) {
  // One row per question and revision. Compare only complete games under the same rules.
  return db.query(
    `WITH scores AS (
 SELECT c.question,r.revision,r.id AS run,c.finished_at,
 count(*) FILTER (WHERE (v->>'pass')::boolean)::int AS passed,
 count(*) FILTER (WHERE v->>'eaten'=v->>'total')::int AS complete,
 avg((v->>'mean')::numeric)::float8 AS mean, max((v->>'mean')::numeric)::float8 AS worst
 FROM review_runs r JOIN review_profiles p ON p.project_id=r.project_id AND p.generation=r.generation
 JOIN review_checks c ON c.run_id=r.id
 CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(c.results)='array' THEN c.results ELSE '[]'::jsonb END) v
 WHERE r.project_id=$1 AND c.question IS NOT NULL AND c.status IN ('passed','failed')
 GROUP BY c.question,r.id,c.finished_at HAVING count(*)=10
 ), ranked AS (
 SELECT *,row_number() OVER (PARTITION BY question ORDER BY finished_at DESC) AS recent,
 row_number() OVER (PARTITION BY question ORDER BY complete DESC,mean) AS best,
 row_number() OVER (PARTITION BY question ORDER BY (finished_at>=now()-interval '24 hours') DESC,complete DESC,mean) AS daybest
 FROM scores)
 SELECT question,revision,run,finished_at,passed,complete,mean,worst,recent::int,best=1 AND complete=10 AS best,
 daybest=1 AND complete=10 AND finished_at>=now()-interval '24 hours' AS today
 FROM ranked WHERE recent<=2 OR best=1 OR daybest=1 ORDER BY question,recent`,
    [pid],
  )
}

// Planning records have no Worker assignment. Each new stage appends to the sequence.
export function stageLike(title: string) {
  return /^(?:第[三四34]问[ ·|｜-]*)?(?:阶段|门槛|里程碑|档位|目标)[一二三四五六七八九十\d]*.{0,35}\d+\s*(?:s|秒)|^\s*(?:[≤<]|达到|压到|降至)?\s*\d+\s*(?:s|秒)(?:以内|以下|\/件|\/枚)?\s*$/i.test(
    title,
  )
}
