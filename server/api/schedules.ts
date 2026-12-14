import type { Db } from '../db.js'
import type { Engine } from '../engine/engine.js'
import { runSchedules } from '../engine/schedules.js'
import { lockTree } from '../engine/work.js'
import type { Resolve } from './collab.js'
import { readBody, type App } from './http.js'

type Change = {
  id?: string
  enabled?: boolean
  title?: string
  scope?: string
  hours?: number
  router?: string
  question?: number
  requestId?: string
}

export function registerSchedules(app: App, db: Db, engine: Engine, resolve: Resolve, base: string) {
  app.post(base + '/schedule', async (ctx) => {
    const a = await resolve(ctx)
    if (!a) return
    if (!a.owner || a.role !== 'human') return ctx.json({ error: '仅项目负责人可以管理循环工单' }, 403)
    const pid = a.projectId
    const b = readBody<Change>(ctx)
    const title = String(b.title ?? '').trim(),
      scope = String(b.scope ?? '').trim()
    const create = b.id === undefined
    if (
      create &&
      (!title ||
        title.length > 240 ||
        !scope ||
        scope.length > 12000 ||
        typeof b.requestId !== 'string' ||
        !b.requestId.trim() ||
        b.requestId.length > 150 ||
        typeof b.router !== 'string' ||
        !b.router ||
        (b.question !== undefined && ![3, 4].includes(b.question)))
    )
      return ctx.json({ error: '请检查循环工单标题、范围、总工和触发条件' }, 400)
    if (
      (create || b.hours !== undefined) &&
      (!Number.isInteger(b.hours) || Number(b.hours) < 1 || Number(b.hours) > 720)
    )
      return ctx.json({ error: '循环间隔需要 1 到 720 个整小时' }, 400)
    if (
      !create &&
      (typeof b.id !== 'string' ||
        (b.enabled !== undefined && typeof b.enabled !== 'boolean') ||
        (b.enabled === undefined && b.hours === undefined))
    )
      return ctx.json({ error: '请选择暂停、恢复或设置周期' }, 400)
    const result = await db
      .tx(async (tx) => {
        await lockTree(tx, pid)
        const row = create
          ? await tx.query(
              `INSERT INTO ticket_schedules(project_id,router_id,title,scope,hours,question,request_key)
          SELECT a.project_id,a.id,$3,$4,$5,$6,$7 FROM agents a JOIN members m ON m.agent_id=a.id AND m.project_id=a.project_id
          WHERE a.project_id=$1 AND a.role='router' AND a.status='active' AND NOT m.suspended AND a.name=$2
          AND ($6::int IS NULL OR EXISTS(SELECT 1 FROM review_profiles WHERE project_id=$1 AND mode='flatbread'))
          ON CONFLICT(project_id,request_key) DO UPDATE SET request_key=excluded.request_key
          WHERE ticket_schedules.title=excluded.title AND ticket_schedules.scope=excluded.scope AND
          ticket_schedules.hours=excluded.hours AND ticket_schedules.router_id=excluded.router_id
          AND ticket_schedules.question IS NOT DISTINCT FROM excluded.question RETURNING id`,
              [pid, b.router, title, scope, b.hours, b.question ?? null, b.requestId],
            )
          : await tx.query(
              `UPDATE ticket_schedules SET enabled=coalesce($3,enabled),hours=coalesce($4,hours),
            next_at=CASE WHEN $3 AND NOT enabled THEN now() WHEN $4::int IS NOT NULL THEN now()+make_interval(hours=>$4) ELSE next_at END
          WHERE project_id=$1 AND id::text=$2 RETURNING id`,
              [pid, b.id, b.enabled ?? null, b.hours ?? null],
            )
        if (!row.rowCount) return null
        await tx.query('UPDATE projects SET version=version+1 WHERE id=$1', [pid])
        return row.rows[0]
      })
      .catch((err) => {
        if (err.code === '23505') return null
        throw err
      })
    if (!result) return ctx.json({ error: '该题已有循环计划，或计划、总工、项目规则不匹配。请检查现有计划。' }, 409)
    if (create || b.enabled) await runSchedules(db, engine, pid)
    ctx.json({ ok: true, id: result.id })
  })
}
