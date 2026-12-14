import { changeRequirement, requirements, type RuleChange, type CheckInput } from '../engine/requirements.js'
import { registerSchedules } from './schedules.js'
import type { Db } from '../db.js'
import type { App, Ctx } from './http.js'
import type { Engine } from '../engine/engine.js'
import { readBody } from './http.js'
import { registerJudge } from './judge.js'

export type Actor = { projectId: string; id: string; name: string; role: string; owner?: boolean }
export type Resolve = (ctx: Ctx) => Promise<Actor | null>

export function registerCollab(app: App, db: Db, engine: Engine, resolve: Resolve, base: string) {
  registerJudge(app, db, resolve, base)
  app.get(base + '/requirements', async (ctx) => {
    const a = await resolve(ctx)
    if (!a) return
    const [p] = await db.query<{ settings: Record<string, unknown> }>('SELECT settings FROM projects WHERE id=$1', [
      a.projectId,
    ])
    ctx.json({ ok: true, ...requirements(p.settings) })
  })
  app.post(base + '/requirements', async (ctx) => {
    const a = await resolve(ctx)
    if (!a) return
    const result = await changeRequirement(db, a.projectId, a, readBody<RuleChange>(ctx))
    ctx.json(result, result.ok ? 200 : 400)
  })
  app.post(base + '/requirement-check', async (ctx) => {
    const a = await resolve(ctx)
    if (!a) return
    const result = await engine.checkRequirement(a.projectId, a, readBody<CheckInput>(ctx))
    ctx.json(result, result.ok ? 200 : 400)
  })
  app.post(base + '/ticket-create', async (ctx) => {
    const a = await resolve(ctx)
    if (!a) return
    const b = readBody<Parameters<Engine['createTicket']>[2]>(ctx)
    const result = await engine.createTicket(a.projectId, a, b)
    ctx.json(result, result.ok ? 200 : 400)
  })
  app.post(base + '/recall', async (ctx) => {
    const a = await resolve(ctx)
    if (!a) return
    const { ticketId, reason } = readBody<{ ticketId: string; reason?: string }>(ctx)
    const ticket = await engine.getTicket(a.projectId, ticketId)
    if (!ticket || !(a.role === 'human' || (a.role === 'router' && ticket.mandate.router === a.name)))
      return ctx.json({ error: '只能撤回自己负责的工单' }, 403)
    ctx.json(
      await engine.personStop(
        a.projectId,
        ticketId,
        String(reason || a.name + ' 撤回工单'),
        a.role === 'router' ? a.name : undefined,
      ),
    )
  })
  app.post(base + '/tasks', async (ctx) => {
    const a = await resolve(ctx)
    if (!a) return
    const result = await engine.changeTasks(a.projectId, a, readBody<Parameters<Engine['changeTasks']>[2]>(ctx))
    ctx.json(result, result.ok ? 200 : 400)
  })
  if (base.startsWith('/__')) {
    registerSchedules(app, db, engine, resolve, base)
    app.get(base + '/trash', async (ctx) => {
      const a = await resolve(ctx)
      if (!a) return
      const rows = await db.query(
        `SELECT id,title,mandate->'trashed' AS removed,mandate->>'parentId' AS "parentId" FROM tickets
        WHERE project_id=$1 AND mandate ? 'trashed' ORDER BY updated_at DESC`,
        [a.projectId],
      )
      ctx.json({ ok: true, items: rows })
    })
  }
  app.get(base + '/reports', async (ctx) => {
    const a = await resolve(ctx)
    if (!a) return
    const records = await db.query(
      `SELECT payload,at FROM events WHERE project_id=$1 AND kind='report.recorded' AND payload->>'ticketId'=$2 ORDER BY id DESC LIMIT 100`,
      [a.projectId, ctx.query.get('ticket')],
    )
    ctx.json({ ok: true, records })
  })
  // The sender and conversation boundaries always come from the authenticated session.
  const member = async (a: Actor) =>
    (
      await db.query(
        `SELECT id FROM members WHERE project_id=$1 AND NOT suspended AND
   (CASE WHEN $3 THEN user_id ELSE agent_id END)=$2`,
        [a.projectId, a.id, a.role === 'human'],
      )
    )[0]?.id
  app.get(base + '/messages', async (ctx) => {
    const a = await resolve(ctx)
    if (!a) return
    const me = await member(a),
      ticket = ctx.query.get('ticket') || null,
      peer = ctx.query.get('peer') || null
    const list = await db.query(
      `SELECT c.id::text,c.sent_at AS at,c.body AS text,c.reply_to::text AS "replyTo",c.read_at AS "readAt",
     s.display_name AS sender,r.display_name AS recipient,c.sender=$2 AS mine
     FROM conversations c JOIN members s ON s.id=c.sender LEFT JOIN members r ON r.id=c.recipient
     WHERE c.project_id=$1 AND ((c.ticket_id=$3) OR ($3 IS NULL AND c.ticket_id IS NULL
     AND ((c.sender=$2 AND ($4::text IS NULL OR r.display_name=$4)) OR (c.recipient=$2 AND ($4 IS NULL OR s.display_name=$4)))))
     ORDER BY c.id DESC LIMIT 100`,
      [a.projectId, me, ticket, peer],
    )
    ctx.json({ ok: true, messages: list.reverse() })
  })
  app.get(base + '/unread', async (ctx) => {
    const a = await resolve(ctx)
    if (!a) return
    const rows = await db.query(
      `SELECT m.display_name AS name,count(*)::int AS n FROM conversations c
    JOIN members m ON m.id=c.sender JOIN members r ON r.id=c.recipient
    WHERE c.project_id=$1 AND (CASE WHEN $3 THEN r.user_id ELSE r.agent_id END)=$2 AND c.read_at IS NULL GROUP BY m.display_name`,
      [a.projectId, a.id, a.role === 'human'],
    )
    ctx.json({ ok: true, unread: rows })
  })
  app.post(base + '/seen', async (ctx) => {
    const a = await resolve(ctx)
    if (!a) return
    const { ids } = readBody<{ ids: string[] }>(ctx)
    if (!Array.isArray(ids) || !ids.every((i) => /^\d{1,18}$/.test(i)))
      return ctx.json({ error: '请指定消息编号' }, 400)
    await db.query(
      'UPDATE conversations SET read_at=now() WHERE project_id=$1 AND recipient=$2 AND id=ANY($3) AND read_at IS NULL',
      [a.projectId, await member(a), ids],
    )
    ctx.json({ ok: true })
  })
  app.post(base + '/messages', async (ctx) => {
    const a = await resolve(ctx)
    if (!a) return
    if (a.role === 'observer') return ctx.json({ error: '观察员只读' }, 403)
    const b = readBody<{ text: string; to?: string; ticketId?: string; replyTo?: string }>(ctx)
    const text = String(b.text ?? '').trim(),
      me = await member(a),
      pid = a.projectId
    let to = b.to,
      ticket = b.ticketId
    if (!text || text.length > 12000) return ctx.json({ error: '请填写 1 至 12000 字' }, 400)
    if (b.replyTo) {
      if (!/^\d{1,18}$/.test(b.replyTo)) return ctx.json({ error: '无效回复' }, 400)
      const [origin] = await db.query(
        `SELECT c.ticket_id,m.display_name FROM conversations c JOIN members m
       ON m.id=CASE WHEN c.sender=$2 THEN c.recipient ELSE c.sender END
       WHERE c.project_id=$1 AND c.id=$3 AND (c.sender=$2 OR c.recipient=$2) AND c.ticket_id IS NULL`,
        [pid, me, b.replyTo],
      )
      if (!origin) return ctx.json({ error: '无法回复该消息' }, 403)
      to = String(origin.display_name)
      ticket = undefined
    }
    const target = ticket
      ? null
      : (
          await db.query('SELECT id FROM members WHERE project_id=$1 AND display_name=$2 AND NOT suspended', [
            pid,
            to,
          ])
        )[0]?.id
    if (!ticket && (!target || target === me)) return ctx.json({ error: '请指定其他项目成员' }, 400)
    const t = ticket ? await engine.getTicket(pid, ticket) : null
    if (ticket && !t) return ctx.json({ error: '找不到工单' }, 404)
    const id = await db.tx(async (tx) => {
      const msg = (
        await tx.query(
          `INSERT INTO conversations(project_id,sender,recipient,ticket_id,body,reply_to)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
          [pid, me, target, ticket, text, b.replyTo],
        )
      ).rows[0]
      await tx.query(
        `INSERT INTO agent_messages(project_id,agent_id,kind,payload)
       SELECT $1,ag.id,$2,$3 FROM agents ag WHERE ag.project_id=$1 AND ag.status='active'
       AND ag.member_id<>$4 AND (ag.member_id=$5 OR ag.name=ANY($6))`,
        [
          pid,
          t ? 'comment' : 'dm',
          JSON.stringify({ messageId: msg.id, ticketId: ticket, sender: a.name, text, replyTo: b.replyTo }),
          me,
          target,
          t ? [t.mandate.router, t.mandate.kind ? null : t.assignments.at(-1)?.member].filter(Boolean) : [],
        ],
      )
      if (b.replyTo) {
        await tx.query('UPDATE conversations SET read_at=COALESCE(read_at,now()) WHERE id=$1 AND recipient=$2', [
          b.replyTo,
          me,
        ])
        if (a.role !== 'human')
          await tx.query(
            `UPDATE agent_messages SET read_at=now()
        WHERE project_id=$1 AND agent_id=$2 AND kind='dm' AND payload->>'messageId'=$3 AND read_at IS NULL`,
            [pid, a.id, String(b.replyTo)],
          )
      }
      if (ticket) await tx.query('UPDATE projects SET version=version+1 WHERE id=$1', [pid])
      return msg.id
    })
    ctx.json({ ok: true, messageId: id })
  })
  if (base.startsWith('/api/')) return
  app.post(base + '/profile', async (ctx) => {
    const a = await resolve(ctx)
    if (!a) return
    if (!a.owner) return ctx.json({ error: '仅负责人可编辑' }, 403)
    const { name, title, manager, prompt } = readBody<Record<string, string>>(ctx)
    if ([title, manager, prompt].some((v) => typeof v !== 'string' || v.length > 4000))
      return ctx.json({ error: '请检查成员设置' }, 400)
    const ok = await db.tx(async (tx) => {
      await tx.query('SELECT id FROM projects WHERE id=$1 FOR UPDATE', [a.projectId])
      const list = (
        await tx.query(
          "SELECT id,name,role,profile->>'manager' AS manager FROM agents WHERE project_id=$1 AND status='active'",
          [a.projectId],
        )
      ).rows
      const current = list.find((m) => m.name === name),
        parent = list.find((m) => m.name === manager)
      if (
        !current ||
        (manager &&
          (current.role !== 'worker' ||
            parent === current ||
            !parent ||
            parent.role === 'observer' ||
            (parent.role === 'worker' &&
              (list.some((m) => m.manager === name) ||
                list.some((m) => m.name === parent.manager && m.role === 'worker')))))
      )
        return false
      await tx.query('UPDATE agents SET profile=$1 WHERE id=$2', [
        JSON.stringify({ title, manager, prompt }),
        current.id,
      ])
      const affected = [current.id]
      if ((current.manager || '') !== manager) {
        for (const m of list) if (m.name === current.manager || m.name === manager) affected.push(m.id)
      }
      await tx.query(
        `INSERT INTO agent_messages(project_id,agent_id,kind,payload)
         SELECT project_id,id,'notice',$3 FROM agents WHERE project_id=$1 AND id=ANY($2)`,
        [
          a.projectId,
          affected,
          JSON.stringify({ text: '岗位、上下级或指令已更新，请用 status 重新读取身份与权限。' }),
        ],
      )
      await tx.query('UPDATE projects SET version=version+1 WHERE id=$1', [a.projectId])
      return true
    })
    ctx.json(ok ? { ok } : { error: '上下级关系无效。最多支持总工、一级执行者、二级执行者。' }, ok ? 200 : 400)
  })
}
