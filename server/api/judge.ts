import { readRequirements } from '../engine/requirements.js'
import { lockTree } from '../engine/work.js'
import { digest } from '../engine/feedback.js'
import { reviewIndex } from '../engine/schedules.js'
import { verifiedJudge } from './judge-identity.js'
import { scoreSummary } from '../engine/work.js'
import { randomBytes } from 'node:crypto'
import type { Resolve } from './collab.js'
import type { App } from './http.js'
import { readBody } from './http.js'
import type { Db } from '../db.js'
import { hashId } from '../util.js'
import { algorithmChecks, submitReview, notifyReview, type Rule } from '../engine/review.js'

// Both the live review list and the commit-time check use the same goal, rule version and SHA.
const approvedGoal = `EXISTS (
  SELECT 1 FROM review_links l JOIN tickets t ON t.id=l.ticket_id
  WHERE l.run_id=r.id AND t.project_id=r.project_id AND t.mandate->>'kind'='goal'
    AND NOT(t.mandate ? 'trashed') AND t.ended->>'outcome'='approved'
    AND t.latest_report->>'requirementsVersion'=$3 AND t.latest_report->'evidence'->>'revision'=r.revision
    AND ($4::boolean OR t.mandate->>'router'=$5)
)`

function aggregate(checks: { status: string }[]) {
  const states = checks.map((c) => c.status)
  if (states.length && states.every((s) => s === 'passed')) return 'passed'
  return ['failed', 'error', 'running', 'manual', 'queued'].find((s) => states.includes(s)) ?? 'queued'
}

export function registerJudge(app: App, db: Db, resolve: Resolve, base: string) {
  app.get(base + '/judge', async (ctx) => {
    const a = await resolve(ctx)
    if (!a) return
    const [config] = await db.query(
      `SELECT mode,checks,generation,last_seen,auto_push,github_runner,github_seen,token_hash IS NOT NULL AS connected,
     CASE WHEN p.settings#>'{requirements,items,0}' IS NOT NULL
       THEN p.settings#>>'{requirements,version}' END AS "requirementsVersion"
   FROM review_profiles JOIN projects p ON p.id=project_id WHERE project_id=$1`,
      [a.projectId],
    )
    const seen = db.changes.hostedProbe.lastSeen(a.projectId)
    if (config?.github_runner && seen > (config.github_seen ? new Date(String(config.github_seen)).getTime() : 0))
      config.github_seen = new Date(seen)
    const runs = await db.query<{ checks: Parameters<typeof digest>[0][] }>(
      `SELECT r.*, ($3::text IS NULL OR ${approvedGoal}) AS "goalApproved",
    (SELECT jsonb_agg(jsonb_build_object('id',c.id,'title',c.title,'question',c.question,
      'threshold',c.threshold,'status',c.status,'results',c.results,'finishedAt',c.finished_at) ORDER BY position)
      FROM review_checks c WHERE c.run_id=r.id) AS checks,
    ARRAY(SELECT ticket_id FROM review_links WHERE run_id=r.id) AS tickets,
    (SELECT jsonb_agg(jsonb_build_object('name',t.name,'role',t.role,'read',t.seen) ORDER BY t.role,t.name)
      FROM (SELECT a.id,a.name,a.role,bool_and(m.read_at IS NOT NULL) AS seen FROM agent_messages m
       JOIN agents a ON a.id=m.agent_id AND m.project_id=a.project_id WHERE m.project_id=r.project_id AND m.kind='notice'
        AND m.payload->>'runId'=r.id::text GROUP BY a.id) t) AS recipients
    FROM review_runs r WHERE project_id=$1 AND ($2::text IS NULL OR r.id::text=$2 OR r.revision=$2)
      ORDER BY created_at DESC LIMIT CASE WHEN $2::text IS NULL THEN 30 ELSE 1 END`,
      [a.projectId, ctx.query.get('id'), config?.requirementsVersion ?? null, !!a.owner || a.role !== 'router', a.name],
    )
    ctx.json({
      ok: true,
      scores: config?.mode === 'flatbread' ? await scoreSummary(db, a.projectId) : [],
      config: config ?? null,
      index: config && !ctx.query.get('id') ? await reviewIndex(db, a.projectId) : [],
      jobs: runs.map((r) => ({
        ...r,
        status: aggregate(r.checks),
        checks: ctx.query.get('compact') === '1' ? r.checks.map(digest) : r.checks,
      })),
    })
  })
  app.post(base + '/judge', async (ctx) => {
    const a = await resolve(ctx)
    if (!a) return
    if (a.role === 'observer') return ctx.json({ error: '只读身份' }, 403)
    const { ticketId, revision } = readBody<{ ticketId?: string; revision: string }>(ctx)
    const result = await submitReview(
      db,
      a.projectId,
      a.name,
      revision,
      ticketId,
      a.role === 'router' ? 'router' : a.role === 'worker' ? 'worker' : 'human',
      a.id,
    )
    ctx.json(result, result.ok ? 200 : 400)
  })
  // Delivery records a reviewed SHA. It does not push, merge or change GitHub state.
  app.post(base + '/deliver', async (ctx) => {
    const a = await resolve(ctx)
    if (!a) return
    if (!a.owner && a.role !== 'router') return ctx.json({ error: '仅项目负责人和总工可登记最终交付' }, 403)
    const { id } = readBody<{ id: string }>(ctx)
    const result = await db.tx(async (tx) => {
      await lockTree(tx, a.projectId)
      const rules = await readRequirements(tx, a.projectId)
      if (
        rules.items.length &&
        !(
          await tx.query(
            `SELECT 1 FROM review_runs r WHERE r.project_id=$1 AND r.id::text=$2 AND ${approvedGoal}`,
            [a.projectId, id, String(rules.version), !!a.owner, a.name],
          )
        ).rowCount
      )
        return { blocked: true }
      const p = (
        await tx.query('SELECT generation,checks FROM review_profiles WHERE project_id=$1 FOR UPDATE', [
          a.projectId,
        ])
      ).rows[0]
      if (!p) return null
      const run = (
        await tx.query(
          `UPDATE review_runs r SET delivered_at=now(),delivered_by=$4 WHERE r.project_id=$1
     AND r.id::text=$2 AND r.generation=$3 AND r.delivered_at IS NULL AND $5>0 AND
     (SELECT count(*) FROM review_checks c WHERE c.run_id=r.id AND status='passed')=$5
     RETURNING revision,id`,
          [a.projectId, id, p.generation, a.name, (p.checks as Rule[]).length],
        )
      ).rows[0]
      if (run)
        await notifyReview(tx, a.projectId, run.id, '最终交付', 'delivered', a.name + ' 已登记 ' + run.revision)
      return run
    })
    if (result?.blocked)
      return ctx.json(
        { error: '请先在负责的总目标关联本版本，核对最新用户要求后带 --run 提交，由人类验收通过再登记' },
        409,
      )
    ctx.json(
      result
        ? { ok: true, ...result }
        : { error: '当前规则下所有审查通过后才能交付同一个提交，已交付版本无需重复登记' },
      result ? 200 : 409,
    )
  })
  if (base.startsWith('/api/')) return
  app.post(base + '/judge-config', async (ctx) => {
    const a = await resolve(ctx)
    if (!a) return
    if (!a.owner) return ctx.json({ error: '仅项目负责人可配置审查' }, 403)
    const b = readBody<{
      q3?: number
      q4?: number
      autoPush?: boolean
      githubRunner?: boolean
      rotate?: boolean
      items?: string[]
    }>(ctx)
    const result = await db.tx(async (tx) => {
      await tx.query('SELECT id FROM projects WHERE id=$1 FOR UPDATE', [a.projectId])
      const p = (await tx.query('SELECT mode FROM review_profiles WHERE project_id=$1 FOR UPDATE', [a.projectId]))
        .rows[0]
      let checks: Rule[], token: string | undefined
      if (p?.mode === 'flatbread') {
        if (
          ![b.q3, b.q4].every((n) => Number.isFinite(n) && Number(n) > 0 && Number(n) <= 100000) ||
          typeof b.autoPush !== 'boolean' ||
          (b.githubRunner !== undefined && typeof b.githubRunner !== 'boolean')
        )
          return null
        checks = algorithmChecks(b.q3!, b.q4!)
        if (b.rotate === true) token = 'judge_' + randomBytes(32).toString('hex')
      } else {
        if (
          !Array.isArray(b.items) ||
          !b.items.length ||
          b.items.length > 15 ||
          b.items.some((t) => typeof t !== 'string' || !t.trim() || t.length > 150)
        )
          return null
        checks = [...new Set(b.items.map((t) => t.trim()))].map((title) => ({ title }))
      }
      await tx.query(
        `INSERT INTO review_profiles(project_id,mode,checks) VALUES ($1,'manual',$2)
     ON CONFLICT(project_id) DO UPDATE SET checks=excluded.checks,
       generation=review_profiles.generation+CASE WHEN review_profiles.checks=excluded.checks THEN 0 ELSE 1 END,
       auto_push=review_profiles.mode='flatbread' AND $3::boolean,
       github_runner=review_profiles.mode='flatbread' AND COALESCE($5::boolean,review_profiles.github_runner),
       token_hash=COALESCE($4,review_profiles.token_hash),
       last_seen=CASE WHEN $4 IS NOT NULL THEN NULL ELSE review_profiles.last_seen END`,
        [a.projectId, JSON.stringify(checks), !!b.autoPush, token ? hashId(token) : null, b.githubRunner ?? null],
      )
      await tx.query('UPDATE projects SET version=version+1 WHERE id=$1', [a.projectId])
      return { ok: true, token }
    })
    ctx.json(
      result ?? { error: '请检查项目审查设置，人工清单需要 1 至 15 条，每条最多 150 字' },
      result ? 200 : 400,
    )
  })
  app.post(base + '/judge-manual', async (ctx) => {
    const a = await resolve(ctx)
    if (!a) return
    if (!a.owner) return ctx.json({ error: '仅负责人可确认人工审查' }, 403)
    const { id, pass } = readBody<{ id: string; pass: boolean }>(ctx)
    if (typeof pass !== 'boolean') return ctx.json({ error: '请选择通过或退回' }, 400)
    const status = pass ? 'passed' : 'failed'
    const ok = await db.tx(async (tx) => {
      const row = (
        await tx.query(
          `UPDATE review_checks c SET status=$3,finished_at=now(),results=$4
     FROM review_runs r JOIN review_profiles p ON r.project_id=p.project_id AND r.generation=p.generation
     WHERE r.id=c.run_id AND r.project_id=$1 AND c.id::text=$2 AND c.status='manual' AND p.mode='manual'
     RETURNING c.run_id,c.title`,
          [a.projectId, id, status, JSON.stringify({ by: a.name })],
        )
      ).rows[0]
      if (!row) return false
      await notifyReview(tx, a.projectId, row.run_id, row.title, status, pass ? '已通过' : '请修改后提交新版本')
      return true
    })
    ctx.json(ok ? { ok } : { error: '这项检查已处理或规则已更新' }, ok ? 200 : 409)
  })
  // Judge credentials are separate from agent identities and scoped to the one adapter.
  app.post('/api/v1/judge/:op', async (ctx) => {
    const token = String(ctx.req.headers.authorization || '').replace(/^Bearer /, '')
    const hosted = await verifiedJudge(token)
    const probe = hosted && ctx.params.op === 'probe' && process.env.MULTI_INSTANCE !== '1'
    const revision = db.changes.reviews.revision
    if (probe && db.changes.hostedProbe.skip(revision)) return ctx.json({ ok: true, pending: false })
    const [p] = hosted
      ? await db.query(
          "UPDATE review_profiles SET github_seen=now() WHERE mode='flatbread' AND github_runner RETURNING project_id,generation,seeds",
        )
      : await db.query(
          "UPDATE review_profiles SET last_seen=now() WHERE mode='flatbread' AND token_hash=$1 RETURNING project_id,generation,seeds",
          [hashId(token)],
        )
    if (!p && hosted && ctx.params.op === 'probe') {
      if (probe) db.changes.hostedProbe.remember(revision, '')
      return ctx.json({ ok: true, pending: false })
    }
    if (!p) return ctx.json({ error: '评测端凭证无效' }, 401)
    const pid = p.project_id
    const eligible = `y.project_id=$1 AND y.generation=$2 AND x.question IN (3,4) AND (x.status='queued'
       OR (x.status='running' AND x.claimed_at<now()-interval '1 hour')
       OR (x.status='error' AND x.attempts<2 AND x.finished_at<now()-interval '15 minutes'))`
    if (ctx.params.op === 'probe') {
      const [check] = await db.query(
        `SELECT coalesce(bool_or(${eligible}), false) AS pending,
           coalesce(bool_or(x.status='running' OR (x.status='error' AND x.attempts<2)), false) AS retry
         FROM review_checks x JOIN review_runs y ON y.id=x.run_id
         WHERE y.project_id=$1 AND y.generation=$2 AND x.question IN (3,4)`,
        [pid, p.generation],
      )
      if (probe && !check.pending && !check.retry) db.changes.hostedProbe.remember(revision, String(pid))
      return ctx.json({ ok: true, pending: check.pending })
    }
    if (ctx.params.op === 'claim') {
      const [job] = await db.query(
        `UPDATE review_checks c SET status='running',attempts=c.attempts+1,finished_at=NULL,claim=gen_random_uuid(),claimed_at=now()
     FROM review_runs r WHERE c.run_id=r.id AND c.id=(SELECT x.id FROM review_checks x JOIN review_runs y ON y.id=x.run_id
       WHERE ${eligible} ORDER BY y.created_at,x.position LIMIT 1 FOR UPDATE OF x SKIP LOCKED)
     RETURNING c.id,c.claim,c.question,r.revision`,
        [pid, p.generation],
      )
      return ctx.json({
        ok: true,
        job: job ? { ...job, seeds: (p.seeds as Record<string, number[]>)[String(job.question)] } : null,
      })
    }
    const b = readBody<{
      id: string
      claim: string
      results: Array<{ seed: number; total: number; eaten: number; seconds: number }>
    }>(ctx)
    if (!['finish', 'failed'].includes(ctx.params.op)) return ctx.json({ error: '未知操作' }, 404)
    const result = await db.tx(async (tx) => {
      const check = (
        await tx.query(
          `SELECT c.* FROM review_checks c JOIN review_runs r ON r.id=c.run_id
     WHERE r.project_id=$1 AND c.id::text=$2 AND c.claim::text=$3 AND c.status='running' AND r.generation=$4 FOR UPDATE OF c`,
          [pid, b.id, b.claim, p.generation],
        )
      ).rows[0]
      if (!check) return { ok: false, error: '任务或领取凭证已失效' }
      const seeds = (p.seeds as Record<string, number[]>)[String(check.question)]
      let status = 'error',
        summary = '评测端异常，可重试',
        results = null
      if (ctx.params.op === 'finish') {
        if (
          !Array.isArray(b.results) ||
          b.results.length !== 10 ||
          !b.results.every(
            (r, i) =>
              r &&
              r.seed === seeds[i] &&
              Number.isSafeInteger(r.total) &&
              r.total > 0 &&
              Number.isSafeInteger(r.eaten) &&
              r.eaten >= 0 &&
              r.eaten <= r.total &&
              Number.isFinite(r.seconds) &&
              r.seconds > 0,
          )
        )
          return { ok: false, error: '需要该题十个固定种子依次对应的完整实测结果' }
        results = b.results.map(({ total, eaten, seconds }, i) => ({
          round: i + 1,
          total,
          eaten,
          seconds,
          mean: seconds / total,
          pass: eaten === total && seconds / total < Number(check.threshold),
        }))
        status = results.every((r) => r.pass) ? 'passed' : 'failed'
        summary = '固定十局通过 ' + results.filter((r) => r.pass).length + '/10'
      }
      await tx.query('UPDATE review_checks SET status=$1,results=$2,finished_at=now(),claim=NULL WHERE id=$3', [
        status,
        JSON.stringify(results),
        check.id,
      ])
      await notifyReview(tx, String(pid), check.run_id, check.title, status, summary)
      return { ok: true, status }
    })
    ctx.json(result, result.ok ? 200 : 409)
  })
}
