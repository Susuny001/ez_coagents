import { gate, requirements } from '../engine/requirements.js'
import { feedback } from '../engine/feedback.js'
import { patrol } from '../engine/schedules.js'
import { deviceHash } from './pairing.js'
import type { Evidence } from '../engine/types.js'
import { scoreSummary } from '../engine/work.js'
import { registerCollab } from './collab.js'
import { commandsFor, promptFor } from './instructions.js'
import { routerDuty, type RosterEntry } from '../engine/duty.js'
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

interface AgentCtx { projectId: string; agentId: string; name: string; role: string; hasMail?: boolean }

async function authenticate(db: Db, ctx: Ctx): Promise<AgentCtx | null> {
  const header = ctx.req.headers.authorization
  if (header == null || !header.startsWith('Bearer ')) return null
  const token = header.slice(7).trim()
  const digest = deviceHash(token) ?? (/^sat_[A-Za-z0-9_-]{32}$/.test(token)
    ? (await promisify(scrypt)(token, 'superteam-agent-token', 32) as Buffer).toString('hex')
    : null)
  if (!digest) return null
  if (ctx.path === '/api/v1/agent/doctor') {
    const [a] = await db.query(
      `SELECT a.id,a.project_id,a.name,a.role FROM agents a JOIN members m ON m.id=a.member_id
       WHERE a.status='active' AND NOT m.suspended AND a.token_hash=$1`,
      [digest],
    )
    return a
      ? { projectId: String(a.project_id), agentId: String(a.id), name: String(a.name), role: String(a.role) }
      : null
  }
  const mail = ctx.path === '/api/v1/agent/inbox'
    ? ', EXISTS (SELECT 1 FROM agent_messages WHERE agent_id=identity.id AND read_at IS NULL) AS mail'
    : ''
  const [row] = await db.query(`WITH identity AS (
     SELECT a.id,a.project_id,a.name,a.role FROM agents a JOIN members m ON m.id=a.member_id
     WHERE a.status='active' AND NOT m.suspended AND a.token_hash=$1
   ), seen AS (
     UPDATE agents SET last_seen_at=now() WHERE id IN (SELECT id FROM identity)
       AND (last_seen_at IS NULL OR last_seen_at<now()-interval '90 seconds') RETURNING project_id
   ), changed AS (
     UPDATE projects SET version=version+1 WHERE id IN (SELECT project_id FROM seen)
   ) SELECT identity.*${mail} FROM identity`,[digest])
  return row ? { projectId: String(row.project_id), agentId: String(row.id), name: String(row.name), role: String(row.role), hasMail: row.mail === true } : null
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

  app.get('/api/v1/agent/doctor', async (ctx) => {
    const a = await guard(ctx)
    if(!a)return
    const [row] = await db.query(
      'SELECT last_seen_at,session_started_at,session_ended_at FROM agents WHERE id=$1',
      [a.agentId],
    )
    ctx.json({
      ok: true,
      agent: a.name,
      role: a.role,
      ...row,
      serverTime: nowIso(),
      next: '认证正常，用 connect 恢复并读取 instructions。处理完消息后用 watch --wait 60 值守，返回后重查 status',
    })
  })

  /** 心跳 + 会话生命周期上报。 */
  app.post('/api/v1/agent/heartbeat', async (ctx) => {
    const a = await guard(ctx)
    if (a == null) return
    const b = readBody<{ session?: 'started' | 'ended' | 'alive' }>(ctx)
    const session = String(b.session ?? 'alive')
    if (a.role === 'router' && session === 'ended')
      return ctx.json({ error: '总工结束会话请使用 exit --confirm-exit 并附交接说明' }, 400)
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

  // Keep dispatch independent of project history, scoring, patrol and the effects queue.
  app.get('/api/v1/agent/dispatch', async (ctx) => {
    const a = await guard(ctx)
    if (!a) return
    if (a.role !== 'router') return ctx.json({ error: '仅总工可查看派工清单' }, 403)
    const parent = ctx.query.get('parent') || null
    const [snapshot] = await db.query<{
      paused: boolean
      workers: { name: string; recent: boolean; load: string[] }[]
      tasks: { id: string; parentId?: string; ended?: string }[]
    }>(
      `WITH work AS (
         SELECT id,title,mandate->>'router' AS router,mandate->>'parentId' AS parent,
           mandate->>'kind' AS kind,ended->>'outcome' AS outcome,latest_report->>'state' AS report,
           CASE WHEN NOT (mandate ? 'kind') THEN assignments->-1 END AS assignee
         FROM tickets WHERE project_id=$1 AND NOT (mandate ? 'trashed')
           AND (ended IS NULL OR id=$3 OR mandate->>'parentId'=$3)
       ) SELECT coalesce(settings->>'paused'='true',false) AS paused,
         coalesce((SELECT jsonb_agg(jsonb_build_object(
           'name',a.name,'recent',coalesce(a.last_seen_at>now()-interval '10 minutes'
             AND (a.session_ended_at IS NULL OR a.last_seen_at>a.session_ended_at),false),
           'load',ARRAY(SELECT id FROM work WHERE outcome IS NULL AND assignee->>'member'=a.name
              AND assignee->>'state' IN ('pending','running'))) ORDER BY a.name)
           FROM agents a JOIN members m ON m.id=a.member_id
           WHERE a.project_id=$1 AND a.status='active' AND a.role='worker' AND NOT m.suspended),'[]') AS workers,
         coalesce((SELECT jsonb_agg(jsonb_build_object('id',id,'title',title,'parentId',parent,
           'kind',coalesce(kind,'work'),'member',assignee->>'member','assignment',assignee->>'state',
           'report',report,'ended',outcome) ORDER BY id)
           FROM work WHERE router=$2 AND ($3::text IS NULL OR id=$3 OR parent=$3)),'[]') AS tasks
       FROM projects WHERE id=$1`,
      [a.projectId, a.name, parent],
    )
    if (parent && !snapshot.tasks.some((t) => t.id === parent))
      return ctx.json({ error: '找不到你负责的上级工单，请用 dispatch 查看本人任务' }, 404)
    ctx.json({
      ok: true, router: a.name, ...snapshot,
      childCount: parent ? snapshot.tasks.filter((t) => t.parentId === parent).length : undefined,
      next: '核对 ticket 和 requirements，确认可派后用 ticket-create --parent 上级ID --member 成员名 --title 标题 --scope 范围 --request-id 唯一键。load 含其他总工的任务，recent 仅代表最近连接。',
    })
  })

  /** 概览：成员身份、项目规则、历史上下文。 */
  app.get('/api/v1/agent/overview', async (ctx) => {
    const a = await guard(ctx)
    if (a == null) return
    const [proj, members, tickets, hooks, reviews] = await Promise.all([
      db.query(`SELECT name, description, settings, (SELECT mode FROM review_profiles WHERE project_id=$1) AS mode FROM projects WHERE id = $1`, [a.projectId]),
      db.query<RosterEntry>(`SELECT m.kind, m.role, m.display_name, a.profile, a.last_seen_at, a.session_ended_at FROM members m LEFT JOIN agents a ON a.id=m.agent_id WHERE m.project_id = $1 AND NOT m.suspended`, [a.projectId]),
      engine.listTickets(a.projectId),
      db.query('SELECT repo FROM github_hooks WHERE project_id=$1', [a.projectId]),
      feedback(db,a.projectId,a.agentId),
    ])
    const settings = ((proj[0] as Record<string, unknown>).settings ?? {}) as Record<string, unknown>
    const rules = requirements(settings)
    const checked = tickets.map((t) => ({ t, check: gate(t, rules) }))
    ctx.json({
      ok: true,
      requirements: rules,
      project: {
        repo: hooks[0]?.repo ?? null,
        name: String((proj[0] as Record<string, unknown>).name),
        description: String((proj[0] as Record<string, unknown>).description ?? ''),
      },
      you: { name: a.name, role: a.role },
      ...promptFor(a.role, members.find(m => m.display_name === a.name)?.profile ?? {}, settings, proj[0].mode, a.name),
      reviews,
      handoff:
        a.role === 'router'
          ? {
              ...routerDuty(a.name, tickets, members, rules),
              patrol: await patrol(db,a.projectId,a.name),
              active: checked
                .filter(({ t }) => !t.ended && t.mandate.router === a.name)
                .map(({ t, check }) => ({
                  id: t.id,
                  title: t.title,
                  scope: t.mandate.scope,
                  lastInput: t.inputs.at(-1)?.text,
                  action:
                    check.state === 'conflict' ? (t.mandate.kind ? '等待人类解决目标冲突' : '请澄清冲突并退回执行者') :
                    check.state === 'fix' ? '修正实现后重新核对' :
                    check.state === 'stale' ? '按最新要求重新自查' :
                    t.mandate.kind && t.latest_report?.state === 'ready'
                      ? '等待人类验收'
                      : t.mandate.kind
                        ? '由你负责，汇总并交付'
                        : t.latest_report?.state === 'ready'
                          ? '验收或退回'
                          : '跟进执行',
                })),
              scores: await scoreSummary(db, a.projectId),
              pending: await db.query(
                `SELECT key,label,meta->>'router' AS router,state->'evaluating'->'triggerIds' AS "triggerIds"
                 FROM threads WHERE project_id=$1 AND (state->'evaluating'->>'id' IS NOT NULL OR jsonb_array_length(state->'queued')>0)
                 AND COALESCE(meta->>'router',(SELECT ag.name FROM agents ag JOIN projects p ON p.id=ag.project_id
                   WHERE ag.project_id=$1 AND ag.role='router' AND ag.status='active'
                   ORDER BY (ag.name=p.settings->>'router') DESC NULLS LAST,ag.created_at LIMIT 1))=$2`,
                [a.projectId, a.name],
              ),
            }
          : undefined,
      commands: commandsFor(a.role, members.some(m => m.role === 'worker' && m.profile?.manager === a.name)),
      members: members.map((m) => ({
        kind: String(m.kind),
        role: String(m.role),
        name: String(m.display_name),
        manager: m.profile?.manager,
        title: m.profile?.title,
      })),
      settings: { acceptMode: String(settings.acceptMode ?? 'manual'), paused: settings.paused === true },
      tickets: checked.map(({ t, check }) => ({
        id: t.id,
        title: t.title,
        ended: t.ended,
        router: t.mandate.router,
        parentId: t.mandate.parentId,
        kind: t.mandate.kind || 'work',
        step: t.mandate.step,
        target: t.mandate.target,
        question: t.mandate.question,
        strict: t.mandate.strict,
        judge: t.mandate.judge,
        assignment: t.mandate.kind ? null : t.assignments.at(-1),
        report: t.latest_report,
        check,
        mine:
          a.role === 'router'
            ? t.mandate.router === a.name
            : !t.mandate.kind && t.assignments.some((x) => x.agentId === a.agentId && x.state !== 'ended'),
        stage: engine.stageOf(t, check),
      })),
      discipline: a.role === 'router' ? '先查 reviews、handoff.patrol、reviewQueue 和 needsHelp，核对派工负载，处理完再 watch --wait 60。'
        : a.role === 'worker' ? '只接本人执行单，先 ack 再 ticket。ready 申请复核后继续接收退回和新安排。'
        : '只读观察。不得派工、执行、发言、审批或交付。',
    })
  })

  // Only the public discussion thread is replayable here. DMs use /messages.
  app.get('/api/v1/agent/discussion', async ctx => {
    const a = await guard(ctx)
    if (!a) return
    const messages = await db.query(
      `SELECT id, actor_id AS actor, at, text FROM triggers
       WHERE project_id=$1 AND thread_key='web:general' ORDER BY at DESC,id DESC LIMIT 50`, [a.projectId])
    ctx.json({ok:true,messages:messages.reverse()})
  })

  /** 收件箱（邮箱）：assignment / input / candidate / relay / notice。 */
  app.get('/api/v1/agent/inbox', async ctx => {
    const wait = Math.min(16_000, Math.max(0, Number(ctx.query.get('waitMs')) || 0))
    const revision = db.changes.mail.revision
    await effects.settled()
    let a = await guard(ctx)
    if (a == null) return
    if (wait > 0 && !a.hasMail && !ctx.res.destroyed) {
      // No pool checkout while waiting. Track commits before the first read
      // so an insert between the read and registering a listener isn't lost.
      const abort = new AbortController()
      const close = () => abort.abort()
      ctx.res.once('close', close)
      try {
        await db.changes.mail.wait(revision, wait, abort.signal)
      } finally {
        ctx.res.off('close', close)
      }
      if (ctx.res.destroyed) return
      a = await guard(ctx) // membership, role and token may have changed
      if (!a) return
    }
    const rows = !a.hasMail ? [] : await db.query(
      `SELECT id, kind, payload, created_at FROM agent_messages WHERE agent_id = $1 AND read_at IS NULL
        ORDER BY CASE WHEN payload->>'kind'='requirements' THEN -1 WHEN kind IN ('candidate','assignment','dm','input','comment') THEN 0
          WHEN kind='notice' AND (payload ? 'runId' OR payload ? 'cycle') THEN 1 ELSE 2 END,
          CASE WHEN kind='notice' AND (payload ? 'runId' OR payload ? 'cycle') THEN id END DESC, id LIMIT 50`,
      [a.agentId])
    const messages = (rows as Array<Record<string, unknown>>).map(m => ({
      id: Number(m.id), kind: String(m.kind), payload: m.payload, createdAt: isoOf(m.created_at),
    }))
    ctx.json({ ok: true, count: messages.length, messages, ...(wait ? { waited: true } : {}), ...(a.role === 'router' ? { patrolSeconds: 60 } : {}) })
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
    const [p] = await db.query<{ settings: Record<string, unknown> }>('SELECT settings FROM projects WHERE id=$1', [a.projectId])
    const rules = requirements(p.settings)
    ctx.json({ ok: true, ticket: t, requirements: rules, check: gate(t, rules) })
  })

  /** 上报报告。 */
  app.post('/api/v1/agent/report', async (ctx) => {
    const a = await guard(ctx)
    if (a == null) return
    const b = readBody<{
      ticketId?: string
      state?: string
      summary?: string
      question?: string
      progress?: number
      evidence?: Evidence
    }>(ctx)
    const state = String(b.state ?? '')
    if (!['progress', 'waiting', 'ready', 'blocked', 'failed', 'dropped'].includes(state)) {
      return ctx.json({ ok: false, error: 'state 必须是 progress|waiting|ready|blocked|failed|dropped' }, 400)
    }
    const r = await engine.report(
      a.projectId,
      a.agentId,
      String(b.ticketId ?? ''),
      state as 'progress' | 'waiting' | 'ready' | 'blocked' | 'failed' | 'dropped',
      String(b.summary ?? ''),
      b.question == null ? undefined : String(b.question),
      b.progress,
      b.evidence,
    )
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
  app.post('/api/v1/agent/decide', async (ctx) => {
    const a = await guard(ctx)
    if (a == null) return
    if (a.role !== 'router') return ctx.json({ ok: false, error: 'decide 只属于 Router（总工）' }, 403)
    const b = readBody<{ triggerIds?: string[]; triggerId?: string; kind?: string; member?: string; scope?: string; title?: string; judge?:boolean; reason?: string }>(ctx)
    const triggerIds = Array.isArray(b.triggerIds) ? b.triggerIds.map(String) : (b.triggerId != null ? [String(b.triggerId)] : [])
    const kind = b.kind === 'goal' ? 'accept' : String(b.kind ?? 'accept')
    if (!['accept', 'stop', 'ignore', 'unavailable'].includes(kind)) {
      return ctx.json({ ok: false, error: 'kind 必须是 goal|accept|stop|ignore|unavailable' }, 400)
    }
    const r = await engine.decide(a.projectId, `router:${a.name}`, {
      triggerIds,
      kind: kind as 'accept' | 'stop' | 'ignore' | 'unavailable',
      member: b.member == null ? undefined : String(b.member),
      scope: b.scope == null ? undefined : String(b.scope),
      title: b.title == null ? undefined : String(b.title),
      judge: b.judge === true,
      goal: b.kind === 'goal',
      reason: b.reason == null ? undefined : String(b.reason),
    })
    if (r.ok) await engine.evaluateDue(a.projectId)
    await effects.processDue()
    ctx.json(r)
  })

  app.post('/api/v1/agent/goal-report', async (ctx) => {
    const a = await guard(ctx)
    if(!a)return
    const b = readBody<{ ticketId: string; submit?: boolean; summary: string; evidence?: Evidence }>(ctx)
    ctx.json(
      await engine.reportGoal(
        a.projectId,
        b.ticketId,
        { ...a, id: a.agentId },
        b.submit === true,
        String(b.summary ?? ''),
        b.evidence,
      ),
    )
  })
  app.post('/api/v1/agent/assess', async (ctx) => {
    const a = await guard(ctx)
    if(!a)return
    const b = readBody<{ ticketId: string; reportAt: string; action: string; reason: string }>(ctx)
    if (
      a.role !== 'router' ||
      !b.reportAt ||
      !['approve', 'return'].includes(b.action) ||
      !String(b.reason ?? '').trim()
    )
      return ctx.json({ error: '由总工注明依据和报告时间，办理验收或退回' }, 403)
    const r =
      b.action === 'approve'
        ? await engine.approve(a.projectId, b.ticketId, a.name, b.reportAt, a.name, String(b.reason))
        : await engine.personAnswer(a.projectId, b.ticketId, String(b.reason), a.name, b.reportAt)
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
  app.post('/api/v1/agent/exit', async (ctx) => {
    const a = await guard(ctx)
    if (a == null) return
    const b = readBody<{ note?: string; confirm?: boolean }>(ctx)
    if (a.role === 'router' && (b.confirm !== true || !String(b.note ?? '').trim()))
      return ctx.json(
        { error: '总工值守中。请用 watch --wait 60 定期重查 status。确认允许交班时用 exit --confirm-exit -- 公开交接摘要' },
        409,
      )
    await db.query(`UPDATE agents SET session_ended_at = now() WHERE id = $1`, [a.agentId])
    await db.query(`INSERT INTO agent_messages (project_id, agent_id, kind, payload) VALUES ($1,$2,'notice',$3)`,
      [a.projectId, a.agentId, JSON.stringify({ kind: 'exit', note: String(b.note ?? ''), at: nowIso() })])
    await engine.recordEvent(a.projectId, 'agent.session.ended', { agent: a.name, note: String(b.note ?? '') })
    await db.query('UPDATE projects SET version=version+1 WHERE id=$1',[a.projectId])
    ctx.json({ ok: true })
  })

  // CLI 下载入口也挂在这里由 index.ts 处理静态文件。
}
