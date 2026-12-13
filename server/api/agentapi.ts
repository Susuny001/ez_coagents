import {registerCollab,instructions} from './collab.js'
/**
 * /api/v1/*：AI 成员（Codex Cloud 会话）的公网接入面。
 * Bearer 令牌认证（可吊销）；提供收件箱、决定、报告、讨论、交接、状态保存/恢复。
 */
import type { Db } from '../db.js'
import type { App, Ctx } from './http.js'
import { readBody } from './http.js'
import type { Engine } from '../engine/engine.js'
import type { Effects } from '../engine/effects.js'
import { scrypt } from 'node:crypto'
import { promisify } from 'node:util'
import { isoOf, nowIso } from '../util.js'

export interface AgentApiDeps {
  db: Db
  engine: Engine
  effects: Effects
}

interface AgentCtx { projectId: string; agentId: string; name: string; role: string }

async function authenticate(db: Db, ctx: Ctx): Promise<AgentCtx | null> {
  const header = ctx.req.headers.authorization
  if (header == null || !header.startsWith('Bearer ')) return null
  const token = header.slice(7).trim()
  if (!/^sat_[A-Za-z0-9_-]{32}$/.test(token)) return null
  const digest = await promisify(scrypt)(token, 'superteam-agent-token', 32) as Buffer
  const [row] = await db.query(`WITH identity AS (
     SELECT a.id,a.project_id,a.name,a.role FROM agents a JOIN members m ON m.id=a.member_id
     WHERE a.status='active' AND NOT m.suspended AND a.token_hash=$1
   ), seen AS (
     UPDATE agents SET last_seen_at=now() WHERE id IN (SELECT id FROM identity)
       AND (last_seen_at IS NULL OR last_seen_at<now()-interval '30 seconds') RETURNING project_id
   ), changed AS (
     UPDATE projects SET version=version+1 WHERE id IN (SELECT project_id FROM seen)
   ) SELECT * FROM identity`,[digest.toString('hex')])
  return row ? { projectId: String(row.project_id), agentId: String(row.id), name: String(row.name), role: String(row.role) } : null
}

export function registerAgentApi(app: App, deps: AgentApiDeps): void {
  const { db, engine, effects } = deps

  const guard = async (ctx: Ctx): Promise<AgentCtx | null> => {
    const a = await authenticate(db, ctx)
    if (a == null) {
      ctx.json({ error: 'invalid_token', message: '令牌无效或已被吊销' }, 401)
      return null
    }
    const command = ctx.path.split('/').pop()!
    if ((['ack','inputs-read','report','transfer','handback','bind-thread'].includes(command) && a.role !== 'worker')
        || (a.role === 'observer' && command === 'message')) {
      ctx.json({ error: '当前角色无权执行此操作' }, 403)
      return null
    }
    return a
  }

  registerCollab(app,db,engine,async ctx=>{
    const a=await guard(ctx)
    return a?{...a,id:a.agentId}:null
  },'/api/v1/agent')

  // Explicit external telemetry. Never infer private model calls from wall-clock duration.
  app.post('/api/v1/agent/trace',async ctx=>{
    const a=await guard(ctx)
    if(!a)return
    const {ticketId,type,durationMs,summary,failed}=readBody<{ticketId:string;type:string;durationMs:number;summary:string;failed?:boolean}>(ctx)
    if(!['tool','llm'].includes(type)||!Number.isSafeInteger(durationMs)||durationMs<0||durationMs>86400000||typeof summary!=='string'||!summary.trim()||summary.length>2000)
      return ctx.json({error:'请提供 tool 或 llm、毫秒数和不含敏感信息的操作摘要'},400)
    const ok=await db.tx(async tx=>{
      const ticket=(await tx.query("SELECT assignments->-1 AS current,mandate FROM tickets WHERE project_id=$1 AND id=$2 AND ended IS NULL FOR UPDATE",[a.projectId,ticketId])).rows[0]
      const current=ticket?.current as {agentId:string;id:string;state:string}
      const router=a.role==='router'&&(ticket?.mandate as {router?:string})?.router===a.name
      if(!ticket||!router&&!(a.role==='worker'&&current?.agentId===a.agentId&&current.state==='running'))return false
      await tx.query('INSERT INTO events(project_id,kind,payload) VALUES ($1,$2,$3)',[a.projectId,'trace.'+type,JSON.stringify({ticketId,assignmentId:current?.id,actor:a.name,durationMs,summary,failed:failed===true})])
      await tx.query('UPDATE projects SET version=version+1 WHERE id=$1',[a.projectId])
      return true
    })
    ctx.json(ok?{ok:true}:{error:'仅当前工单的总工或已认领执行者可上报'},ok?200:403)
  })

  /** 心跳 + 会话生命周期上报。 */
  app.post('/api/v1/agent/heartbeat', async ctx => {
    const a = await guard(ctx)
    if (a == null) return
    const b = readBody<{ session?: 'started' | 'ended' | 'alive' }>(ctx)
    const session = String(b.session ?? 'alive')
    if (session === 'started') {
      await db.query(`UPDATE agents SET session_started_at = now(), session_ended_at = null WHERE id = $1`, [a.agentId])
      await engine.recordEvent(a.projectId, 'agent.session.started', { agent: a.name })
    } else if (session === 'ended') {
      await db.query(`UPDATE agents SET session_ended_at = now() WHERE id = $1`, [a.agentId])
      await engine.recordEvent(a.projectId, 'agent.session.ended', { agent: a.name })
    }
    await db.query('UPDATE projects SET version=version+1 WHERE id=$1',[a.projectId])
    ctx.json({ ok: true, agent: a.name, role: a.role, at: nowIso() })
  })

  /** 概览：成员身份、项目规则、历史上下文。 */
  app.get('/api/v1/agent/overview', async ctx => {
    const a = await guard(ctx)
    if (a == null) return
    const [proj, members, tickets, hooks] = await Promise.all([
      db.query(`SELECT name, description, settings FROM projects WHERE id = $1`, [a.projectId]),
      db.query(`SELECT m.kind, m.role, m.display_name, a.profile FROM members m LEFT JOIN agents a ON a.id=m.agent_id WHERE m.project_id = $1 AND NOT m.suspended`, [a.projectId]),
      engine.listTickets(a.projectId),
      db.query('SELECT repo FROM github_hooks WHERE project_id=$1', [a.projectId]),
    ])
    const settings = ((proj[0] as Record<string, unknown>).settings ?? {}) as Record<string, unknown>
    ctx.json({
      ok: true,
      project: { repo: hooks[0]?.repo ?? null, name: String((proj[0] as Record<string, unknown>).name), description: String((proj[0] as Record<string, unknown>).description ?? '') },
      you: { name: a.name, role: a.role },
      instructions:instructions(a.role,members.find(m=>m.display_name===a.name)?.profile as Record<string,unknown>,settings),
      commands:['inbox','ticket','watch','messages','comments','results',
        ...(a.role==='observer'?[]:['dm','reply','comment','review','trace']),
        ...(a.role==='router'?['ticket-create','decide','recall','deliver']:a.role==='worker'?['ack','report',
          ...(members.some(m=>m.role==='worker'&&(m.profile as {manager?:string})?.manager===a.name)?['ticket-create --parent']:[])]:[])],
      members: (members as Array<Record<string, unknown>>).map(m => ({ kind: String(m.kind), role: String(m.role), name: String(m.display_name),manager:(m.profile as any)?.manager,title:(m.profile as any)?.title })),
      settings: { acceptMode: String(settings.acceptMode ?? 'manual'), paused: settings.paused === true },
      tickets: tickets.map(t => ({
        id:t.id, title:t.title, ended:t.ended, router:t.mandate.router,parentId:t.mandate.parentId,assignment:t.assignments.at(-1),report:t.latest_report, mine: t.assignments.some(x => x.agentId === a.agentId),
        stage: engine.stageOf(t),
      })),
      discipline: '报告用结构化字段；卡住用 blocked+question；完成用 ready 等待人工验收。',
    })
  })

  /** 收件箱（邮箱）：assignment / input / candidate / relay / notice。 */
  app.get('/api/v1/agent/inbox', async ctx => {
    const a = await guard(ctx)
    if (a == null) return
    await effects.processDue()
    const rows = await db.query(
      `SELECT id, kind, payload, created_at FROM agent_messages WHERE agent_id = $1 AND read_at IS NULL
        ORDER BY CASE WHEN kind IN ('candidate','assignment','dm','input','comment') THEN 0 ELSE 1 END, id LIMIT 50`,
      [a.agentId])
    const messages = (rows as Array<Record<string, unknown>>).map(m => ({
      id: Number(m.id), kind: String(m.kind), payload: m.payload, createdAt: isoOf(m.created_at),
    }))
    ctx.json({ ok: true, count: messages.length, messages })
  })

  /** 标记收件箱消息已读。 */
  app.post('/api/v1/agent/inbox-read', async ctx => {
    const a = await guard(ctx)
    if (a == null) return
    const b = readBody<{ ids?: number[] }>(ctx)
    const ids = Array.isArray(b.ids) ? b.ids.map(Number) : []
    if (!ids.length || !ids.every(id => Number.isSafeInteger(id) && id > 0)) return ctx.json({error:'请指定消息编号'}, 400)

    const marked = await db.query(`UPDATE agent_messages SET read_at = now() WHERE agent_id = $1 AND id = ANY($2) AND read_at IS NULL RETURNING id`,
      [a.agentId, ids])
    await db.query(`UPDATE conversations c SET read_at=now() FROM agent_messages m JOIN agents a ON a.id=m.agent_id
      WHERE m.agent_id=$1 AND m.id=ANY($2) AND m.kind='dm' AND c.id::text=m.payload->>'messageId' AND c.recipient=a.member_id`,[a.agentId,ids])

    ctx.json({ ok: true, marked: marked.length })
  })

  /** 认领派工。 */
  app.post('/api/v1/agent/ack', async ctx => {
    const a = await guard(ctx)
    if (a == null) return
    const b = readBody<{ assignmentId?: string }>(ctx)
    const r = await engine.assignmentAck(a.projectId, a.agentId, String(b.assignmentId ?? ''))
    ctx.json(r)
  })

  /** 输入已读。 */
  app.post('/api/v1/agent/inputs-read', async ctx => {
    const a = await guard(ctx)
    if (a == null) return
    const b = readBody<{ ticketId?: string; inputIds?: string[] }>(ctx)
    const r = await engine.inputsRead(a.projectId, a.agentId, String(b.ticketId ?? ''), Array.isArray(b.inputIds) ? b.inputIds.map(String) : [])
    ctx.json(r)
  })

  /** 工单详情（含授权、输入、派工历史）。 */
  app.get('/api/v1/agent/ticket/:id', async ctx => {
    const a = await guard(ctx)
    if (a == null) return
    const t = await engine.getTicket(a.projectId, ctx.params.id)
    if (t == null) return ctx.json({ error: '工单不存在' }, 404)
    ctx.json({ ok: true, ticket: t })
  })

  /** 上报报告。 */
  app.post('/api/v1/agent/report', async ctx => {
    const a = await guard(ctx)
    if (a == null) return
    const b = readBody<{ ticketId?: string; state?: string; summary?: string; question?: string; progress?:number }>(ctx)
    const state = String(b.state ?? '')
    if (!['progress', 'waiting', 'ready', 'blocked', 'failed', 'dropped'].includes(state)) {
      return ctx.json({ ok: false, error: 'state 必须是 progress|waiting|ready|blocked|failed|dropped' }, 400)
    }
    const r = await engine.report(a.projectId, a.agentId, String(b.ticketId ?? ''),
      state as 'progress' | 'waiting' | 'ready' | 'blocked' | 'failed' | 'dropped',
      String(b.summary ?? ''), b.question == null ? undefined : String(b.question),b.progress)
    await effects.processDue()
    ctx.json(r)
  })

  /** 参与讨论（A2A）。 */
  app.post('/api/v1/agent/message', async ctx => {
    const a = await guard(ctx)
    if (a == null) return
    const b = readBody<{ text?: string; thread?: string }>(ctx)
    const text = String(b.text ?? '').trim()
    if (text.length === 0) return ctx.json({ ok: false, error: '内容为空' }, 400)
    const r = await engine.agentMessage(a.projectId, a.agentId, text, typeof b.thread === 'string' && b.thread.length > 0 ? b.thread : undefined)
    if (b.thread && b.thread !== 'web:general') await engine.evaluateDue(a.projectId)
    await effects.processDue()
    ctx.json(r)
  })

  /** Router 决定（仅 router 角色可用）。 */
  app.post('/api/v1/agent/decide', async ctx => {
    const a = await guard(ctx)
    if (a == null) return
    if (a.role !== 'router') return ctx.json({ ok: false, error: 'decide 只属于 Router（总工）' }, 403)
    const b = readBody<{ triggerIds?: string[]; triggerId?: string; kind?: string; member?: string; scope?: string; title?: string; judge?:boolean; reason?: string }>(ctx)
    const triggerIds = Array.isArray(b.triggerIds) ? b.triggerIds.map(String) : (b.triggerId != null ? [String(b.triggerId)] : [])
    const kind = String(b.kind ?? 'accept')
    if (!['accept', 'stop', 'ignore', 'unavailable'].includes(kind)) {
      return ctx.json({ ok: false, error: 'kind 必须是 accept|stop|ignore|unavailable' }, 400)
    }
    const r = await engine.decide(a.projectId, `router:${a.name}`, {
      triggerIds, kind: kind as 'accept' | 'stop' | 'ignore' | 'unavailable',
      member: b.member == null ? undefined : String(b.member),
      scope: b.scope == null ? undefined : String(b.scope),
      title: b.title == null ? undefined : String(b.title),
      judge:b.judge===true,
      reason: b.reason == null ? undefined : String(b.reason),
    })
    if (r.ok) await engine.evaluateDue(a.projectId)
    await effects.processDue()
    ctx.json(r)
  })

  /** 交回触发。 */
  app.post('/api/v1/agent/handback', async ctx => {
    const a = await guard(ctx)
    if (a == null) return
    const b = readBody<{ ticketId?: string; triggerId?: string; reason?: string }>(ctx)
    const r = await engine.handback(a.projectId, a.agentId, String(b.ticketId ?? ''), String(b.triggerId ?? ''), String(b.reason ?? ''))
    ctx.json(r)
  })

  /** 交接工单。 */
  app.post('/api/v1/agent/transfer', async ctx => {
    const a = await guard(ctx)
    if (a == null) return
    ctx.json({error:'执行者不能自行改派。请联系总工或项目成员，组长可用 ticket-create --parent 拆分。'},403)
  })

  /** 绑定线程（如自己开的 PR）。 */
  app.post('/api/v1/agent/bind-thread', async ctx => {
    const a = await guard(ctx)
    if (a == null) return
    const b = readBody<{ ticketId?: string; thread?: string; own?: boolean; label?: string }>(ctx)
    const r = await engine.bindThread(a.projectId, a.agentId, String(b.ticketId ?? ''), String(b.thread ?? ''), b.own === true, b.label == null ? undefined : String(b.label))
    ctx.json(r)
  })

  /** 会话状态保存（Codex Cloud 会话终止前保存，下次恢复）。 */
  app.post('/api/v1/agent/state', async ctx => {
    const a = await guard(ctx)
    if (a == null) return
    const b = readBody<{ blob?: unknown; note?: string }>(ctx)
    await db.query(`UPDATE agents SET session_state = $1 WHERE id = $2`,
      [JSON.stringify({ blob: b.blob ?? null, note: b.note ?? '', savedAt: nowIso() }), a.agentId])
    ctx.json({ ok: true, savedAt: nowIso() })
  })

  app.get('/api/v1/agent/state', async ctx => {
    const a = await guard(ctx)
    if (a == null) return
    const rows = await db.query(`SELECT session_state FROM agents WHERE id = $1`, [a.agentId])
    const st = (rows[0] as Record<string, unknown>).session_state ?? {}
    ctx.json({ ok: true, state: st })
  })

  /** 退出：保存状态并标记会话结束。 */
  app.post('/api/v1/agent/exit', async ctx => {
    const a = await guard(ctx)
    if (a == null) return
    const b = readBody<{ note?: string }>(ctx)
    await db.query(`UPDATE agents SET session_ended_at = now() WHERE id = $1`, [a.agentId])
    await db.query(`INSERT INTO agent_messages (project_id, agent_id, kind, payload) VALUES ($1,$2,'notice',$3)`,
      [a.projectId, a.agentId, JSON.stringify({ kind: 'exit', note: String(b.note ?? ''), at: nowIso() })])
    await engine.recordEvent(a.projectId, 'agent.session.ended', { agent: a.name, note: String(b.note ?? '') })
    await db.query('UPDATE projects SET version=version+1 WHERE id=$1',[a.projectId])
    ctx.json({ ok: true })
  })

  // CLI 下载入口也挂在这里由 index.ts 处理静态文件。
}
