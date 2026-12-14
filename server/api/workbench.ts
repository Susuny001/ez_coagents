import { promptFor, roles } from './instructions.js'
import {registerCollab} from './collab.js'
/** /__dsh_a2a/* 工作台控制面（nexus-stage 前端契约的兼容实现）。 */
import type { Db } from '../db.js'
import type { App, Ctx } from './http.js'
import { readBody } from './http.js'
import type { Engine } from '../engine/engine.js'
import type { Watchdog } from '../engine/watchdog.js'
import type { StateView } from '../engine/state.js'
import { shortId } from '../util.js'

export interface WorkbenchDeps {
  db: Db
  engine: Engine
  watchdog: Watchdog
  stateView: StateView
}

const SESSION_COOKIE = 'st_session'

async function sessionToken(ctx: Ctx): Promise<string | null> {
  const key = ctx.req.headers['x-api-key'] as string | undefined
  if (key != null && key.startsWith('web_')) return key
  const c = ctx.cookies[SESSION_COOKIE]
  return c != null && c.startsWith('web_') ? c : null
}

async function resolveProject(db: Db, ctx: Ctx, sync = false) {
  const token = await sessionToken(ctx)
  if (token == null) return null
  const pid=ctx.req.headers['x-project-id']
  if(pid!=null&&(typeof pid!=='string'||!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(pid)))return null
  // One authenticated, user-scoped read for the sidebar and the selected
  // conversation's stamp. Don't copy 100 message bodies across the DB link
  // on every poll. Read receipts update the row's xmin, as do edits.
  const extra = sync ? `,
    (SELECT jsonb_agg(x) FROM (
      SELECT sender.display_name AS name, count(*)::int AS n
      FROM conversations c JOIN members sender ON sender.id=c.sender
      WHERE c.project_id=p.id AND c.recipient=m.id AND c.read_at IS NULL
      GROUP BY sender.display_name
    ) x) AS unread,
    CASE WHEN $3::text IS NOT NULL OR $4::text IS NOT NULL THEN (
      SELECT md5(coalesce(string_agg(x.rev,',' ORDER BY x.id),'')) FROM (
        SELECT c.id, c.id::text || '/' || c.xmin::text AS rev FROM conversations c
        WHERE c.project_id=p.id AND (c.ticket_id=$3 OR ($3 IS NULL AND c.ticket_id IS NULL
          AND EXISTS (SELECT 1 FROM members peer WHERE peer.project_id=p.id AND peer.display_name=$4
            AND ((c.sender=m.id AND c.recipient=peer.id) OR (c.recipient=m.id AND c.sender=peer.id)))))
        ORDER BY c.id DESC LIMIT 100
      ) x
    ) END AS stamp` : ''
  const [r]=await db.query(`SELECT u.id,u.name,p.id AS pid,p.version,p.owner_id=u.id AS owner ${extra} FROM login_sessions s
    JOIN users u ON u.id=s.user_id JOIN projects p ON p.id=COALESCE($2::uuid,s.active_project)
    JOIN members m ON m.user_id=s.user_id AND m.project_id=p.id AND NOT m.suspended
    WHERE s.id=$1 AND s.expires_at>now()`,[token,pid??null,...(sync ? [ctx.query.get('ticket') || null, ctx.query.get('peer') || null] : [])])
  return r?{projectId:String(r.pid),userId:String(r.id),name:String(r.name),owner:r.owner===true,version:Number(r.version),unread:r.unread??[],stamp:r.stamp}:null
}

function unauthorized(ctx: Ctx): void {
  ctx.json({ error: 'unauthorized' }, 401)
}

export function registerWorkbenchRoutes(app: App, deps: WorkbenchDeps): void {
  const { db, engine, stateView } = deps

  registerCollab(app,db,engine,async ctx=>{
    const p=await resolveProject(db,ctx)
    if(!p){unauthorized(ctx);return null}
    return {id:p.userId,name:p.name,role:'human',owner:p.owner,projectId:p.projectId}
  },'/__dsh_a2a')
  const etagFor = (ctx: Ctx): string | null => {
    const inm = ctx.req.headers['if-none-match']
    return inm == null ? null : String(inm)
  }

  const versionTag = (projectId: string, version: number, overview: boolean) => `"${projectId}:${version}${overview ? ':overview' : ''}"`
  const withEtag = async (ctx: Ctx, projectId: string, version:number, build: () => Promise<unknown>, overview = false): Promise<void> => {
    // Tag the version *before* reading, so a concurrent write is never hidden behind a 304.
    const etag = versionTag(projectId, version, overview)
    ctx.header('ETag', etag)
    if (etagFor(ctx) === etag) {
      ctx.res.writeHead(304, { 'Cache-Control': 'no-store' })
      ctx.res.end()
      return
    }
    const body = await build()
    ctx.json(body)
  }

  app.get('/__dsh_a2a/sync', async ctx => {
    const p = await resolveProject(db, ctx, true)
    if (!p) return unauthorized(ctx)
    ctx.json({ok:true, userId:p.userId, tag:versionTag(p.projectId,p.version,ctx.query.get('view')==='overview'),
      unread:p.unread, stamp:p.stamp})
  })

  // Generate on demand. Never add a copy of every prompt to polling responses.
  app.get('/__dsh_a2a/instructions', async ctx => {
    const p = await resolveProject(db, ctx)
    if (!p) return unauthorized(ctx)
    if (!p.owner) return ctx.json({ error: '仅项目负责人可预览成员指令' }, 403)
    const member = ctx.query.get('member')
    const row = (await db.query<{settings: Record<string,unknown>; mode?: string; name?: string; role?: string; profile?: Record<string,unknown>}>(
      `SELECT p.settings,r.mode,a.name,a.role,a.profile FROM projects p
       LEFT JOIN review_profiles r ON r.project_id=p.id
       LEFT JOIN agents a ON a.project_id=p.id AND a.status='active' AND a.name=$2
       WHERE p.id=$1`, [p.projectId,member],
    ))[0]
    const role = member ? row?.role : ctx.query.get('role')
    if (!row || !roles.some(r => r === role) || !role) return ctx.json({error:'请选择当前成员或角色'}, 400)
    ctx.json({ok:true, ...promptFor(role, row.profile ?? {}, row.settings, row.mode, row.name)})
  })

  // Only project events belong on the shared timeline. Private conversations stay out.
  app.get('/__dsh_a2a/timeline', async ctx=>{
    const p=await resolveProject(db,ctx)
    if(!p)return unauthorized(ctx)
    await withEtag(ctx,p.projectId,p.version,async()=>{
      const events=await db.query(`SELECT id,kind,payload,at FROM events WHERE project_id=$1
        AND (payload ? 'ticketId' OR payload ? 'assignmentId') ORDER BY id DESC LIMIT 3001`,[p.projectId])
      return {events:events.slice(0,3000).reverse(),truncated:events.length>3000}
    })
  })

  app.get('/__dsh_a2a/monitor', async ctx => {
    const p = await resolveProject(db, ctx)
    if (!p) return unauthorized(ctx)
    const [health, events] = await Promise.all([
      deps.watchdog.health(p.projectId), deps.watchdog.recentEvents(p.projectId, 40),
    ])
    ctx.json({ health, events })
  })

  app.get('/__dsh_a2a/state', async ctx => {
    const p = await resolveProject(db, ctx)
    if (p == null) return unauthorized(ctx)
    await withEtag(ctx, p.projectId,p.version, async () => {
      return stateView.stateBody(p.projectId, p.userId)
    })
  })

  // A slow cold snapshot must not block read-only access to existing tickets.
  // Recheck membership on every request, and never fetch report bodies for a list.
  app.get('/__dsh_a2a/ticket-preview', async ctx => {
    const p = await resolveProject(db, ctx)
    if (!p) return unauthorized(ctx)
    const id = ctx.query.get('ticket')
    if (id !== null) {
      if (!id || id.length > 120) return ctx.json({ error: '工单编号无效' }, 400)
      const [ticket] = await db.query(
        `SELECT id, title, mandate->>'scope' AS scope, ended->>'outcome' AS outcome,
                latest_report->>'summary' AS summary, latest_report->>'at' AS "reportAt"
         FROM tickets WHERE project_id=$1 AND id=$2 AND NOT (mandate ? 'trashed')`,
        [p.projectId, id],
      )
      if (!ticket) return ctx.json({ error: '当前项目中找不到这张工单' }, 404)
      return ctx.json({ ticket })
    }
    const page = ctx.query.get('page') ?? '0'
    if (!/^\d{1,6}$/.test(page)) return ctx.json({ error: '页码无效' }, 400)
    const rows = await db.query(
      `SELECT id, title FROM tickets WHERE project_id=$1 AND NOT (mandate ? 'trashed')
       ORDER BY created_at DESC, id DESC LIMIT 21 OFFSET $2`,
      [p.projectId, Number(page) * 20],
    )
    ctx.json({ tickets: rows.slice(0, 20), more: rows.length > 20 })
  })

  // Coalesce reads across concurrent members after the membership/version check above.
  // This snapshot contains shared state only. Presence expiry is computed in the browser.
  const shared=new Map<string,{version:number;expires:number;value:Promise<unknown>}>()
  app.get('/__dsh_a2a/superagent', async ctx => {
    const p = await resolveProject(db, ctx)
    if (p == null) return unauthorized(ctx)
    const overview = ctx.query.get('view') === 'overview'
    const key = p.projectId + (overview ? ':overview' : '')
    await withEtag(ctx, p.projectId,p.version, async () => {
      const cached=shared.get(key)
      if(cached?.version===p.version && cached.expires>Date.now())return cached.value
      if(shared.size>=32)shared.delete(shared.keys().next().value!)
      const value=stateView.saState(p.projectId,overview)
      shared.set(key,{version:p.version,expires:Date.now()+60_000,value})
      try{return await value} catch(err){
        if (shared.get(key)?.value === value) shared.delete(key)
        throw err
      }
    },overview)
  })

  /** 工作台写动作（SaPane 的 act()）。 */
  app.post('/__dsh_a2a/superagent', async ctx => {
    const p = await resolveProject(db, ctx)
    if (p == null) return unauthorized(ctx)
    const b = readBody<{
      action?: string
      router?:string
      member?:string
      text?: string
      thread?: string
      ticket_id?: string
      trigger_id?: string
      reason?: string
      reportAt?: string
      settings?: Record<string, unknown>
    }>(ctx)
    const action = String(b.action ?? '')
    switch (action) {
      case 'reroute':
      case 'withdraw':
        return ctx.json(await engine.routeRequest(p.projectId,String(b.thread??''),String(b.router??''),action==='withdraw'))
      case 'message':
      case 'request': {
        const text = String(b.text ?? '').trim()
        if (text.length === 0) return ctx.json({ ok: false, error: '请填写内容' })
        // 新请求 = 新线程；thread 给定时为追加/回复
        const thread = action === 'message' ? 'web:general' : typeof b.thread === 'string' && b.thread.length > 0 ? b.thread : `web:req:${shortId('th')}`
        if(b.router && !(await db.query("SELECT 1 FROM agents WHERE project_id=$1 AND status='active' AND role='router' AND name=$2",[p.projectId,b.router])).length)
          return ctx.json({error:'请选择有效总工'},400)
        const r = await engine.receive(p.projectId, {
          router:action==='request'?b.router:undefined,source: 'web', ext: shortId('w') + ':' + p.userId.slice(0, 8),
          actorId: p.name, actorKind: 'human', person: true, text, thread,
          threadLabel: action === 'message' ? '项目讨论' : '需求', meta: { userId: p.userId },
        })
        await engine.evaluateDue(p.projectId)
        return ctx.json({ ok: r === 'stored' || r === 'duplicate', stored: r, thread })
      }
      case 'approve':
        return ctx.json(await engine.approve(p.projectId, String(b.ticket_id ?? ''), p.name, String(b.reportAt ?? '')))
      case 'answer': {
        const ticketId = String(b.ticket_id ?? '')
        const text = String(b.text ?? '').trim()
        if (text.length === 0) return ctx.json({ ok: false, error: '请填写回答' })
        const r = await engine.personAnswer(p.projectId, ticketId, text)
        return ctx.json(r)
      }
      case 'retry': {
        const r = await engine.personRetry(p.projectId, String(b.ticket_id ?? ''),b.member||undefined)
        return ctx.json(r)
      }
      case 'stop': {
        const r = await engine.personStop(p.projectId, String(b.ticket_id ?? ''), String(b.reason ?? '属主在工作台停止'))
        return ctx.json(r)
      }
      case 'reevaluate': {
        const r = await engine.reevaluate(p.projectId, String(b.trigger_id ?? ''))
        await engine.evaluateDue(p.projectId)
        return ctx.json(r)
      }
      case 'settings': {
        const owner = await db.query('SELECT 1 FROM projects WHERE id=$1 AND owner_id=$2',[p.projectId,p.userId])
        if (!owner.length) return ctx.json({error:'只有负责人可以设置团队'},403)
        const s = b.settings ?? {}
        if(Object.keys(s).some(k=>!['router','paused','acceptMode','goal','routerPrompt','workerPrompt','observerPrompt','delivery'].includes(k))||
           Object.entries(s).some(([k,v])=>k==='paused'?typeof v!=='boolean':typeof v!=='string'||v.length>4000))
           return ctx.json({error:'设置字段无效或内容超过 4000 字'},400)
        if (s.router && !(await db.query("SELECT 1 FROM agents WHERE project_id=$1 AND name=$2 AND role='router' AND status='active'",[p.projectId,s.router])).length)
          return ctx.json({error:'请指定有效的总工'},400)
        await db.tx(async tx => {
          if (['goal','routerPrompt','workerPrompt','observerPrompt','delivery'].some(k=>k in s))await tx.query(`INSERT INTO agent_messages(project_id,agent_id,kind,payload)
            SELECT project_id,id,'notice',$2 FROM agents WHERE project_id=$1 AND status='active'`,[p.projectId,JSON.stringify({text:'团队目标或指令已更新，请用 status 读取。'})])
          const cur = await tx.query(`SELECT settings FROM projects WHERE id = $1 FOR UPDATE`, [p.projectId])
          const merged = { ...(((cur.rows[0] as Record<string, unknown>).settings ?? {}) as Record<string, unknown>), ...s }
          if (s.paused != null) merged.paused = s.paused
          if (s.router != null) merged.router = s.router
          if (s.acceptMode != null) merged.acceptMode = s.acceptMode
          await tx.query(`UPDATE projects SET settings = $1 WHERE id = $2`, [JSON.stringify(merged), p.projectId])
          await tx.query(`UPDATE projects SET version = version + 1 WHERE id = $1`, [p.projectId])
        })
        if (s.router != null || s.paused === true) await engine.resetRouting(p.projectId,s.paused===true)
        await engine.evaluateDue(p.projectId)
        return ctx.json({ ok: true })
      }
      default:
        return ctx.json({ ok: false, error: `未知动作 ${action}` }, 400)
    }
  })

  /** 画布布局（持久化在 kv）。 */
  app.get('/__dsh_a2a/canvas-layout', async ctx => {
    const p = await resolveProject(db, ctx)
    if (p == null) return unauthorized(ctx)
    const rows = await db.query(`SELECT value FROM kv WHERE project_id = $1 AND key = 'canvas-layout'`, [p.projectId])
    const layout = rows.length > 0 ? (rows[0] as Record<string, unknown>).value : undefined
    ctx.json({ layout })
  })

  app.post('/__dsh_a2a/canvas-layout', async ctx => {
    const p = await resolveProject(db, ctx)
    if (p == null) return unauthorized(ctx)
    const b = readBody<{ action?: string; layout?: unknown }>(ctx)
    if (b.action === 'save' || b.action === 'load') {
      if (b.action === 'save' && b.layout != null) {
        await db.query(
          `INSERT INTO kv (project_id, key, value) VALUES ($1,'canvas-layout',$2)
           ON CONFLICT (project_id, key) DO UPDATE SET value = EXCLUDED.value`,
          [p.projectId, JSON.stringify(b.layout)])
        return ctx.json({ ok: true, layout: b.layout })
      }
      const rows = await db.query(`SELECT value FROM kv WHERE project_id = $1 AND key = 'canvas-layout'`, [p.projectId])
      return ctx.json({ ok: true, layout: rows.length > 0 ? (rows[0] as Record<string, unknown>).value : undefined })
    }
    ctx.json({ ok: false, error: '未知 action' }, 400)
  })

  // Canvas groups organise project members without changing account permissions.
  app.post('/__dsh_a2a/canvas', async ctx => {
    const p = await resolveProject(db, ctx)
    if (!p) return unauthorized(ctx)
    const b = readBody<{type:string;name?:string;team?:string;ids?:string[];ops?:Array<{op:string;id:string}>}>(ctx)
    const name = String(b.name ?? b.team ?? '').trim()
    if (!name || name.length>40) return ctx.json({error:'请在团队成员页管理项目身份'},400)
    const result = await db.tx(async tx => {
      await tx.query('SELECT id FROM projects WHERE id=$1 FOR UPDATE', [p.projectId])
      const members = (await tx.query(`SELECT user_id,agent_id FROM members WHERE project_id=$1 AND NOT suspended`, [p.projectId])).rows
      const all = members.map(m=>m.agent_id?'agent:'+m.agent_id:'user:'+m.user_id)
      const row = (await tx.query("SELECT value FROM kv WHERE project_id=$1 AND key='groups'", [p.projectId])).rows[0]
      const groups = (row?.value ?? []) as Array<{name:string;ids:string[]}>
      const group = groups.find(g=>g.name===name)
      const ids = Array.isArray(b.ids) ? [...new Set(b.ids.filter(i=>all.includes(i)))] : []
      if (name==='main') return {error:'主组包含所有成员，框选卡片后点击建队即可另建分组'}
      if (b.type==='create-team') {
        if (group || ids.length<2) return {error:'请选择至少两名成员并使用新组名'}
        groups.push({name,ids})
      } else if (!group) return {error:'该分组不存在'}
      else if (b.type==='remove-team') groups.splice(groups.indexOf(group),1)
      else if (b.type==='add-member') group.ids=[...new Set([...group.ids,...ids])]
      else if (b.type==='remove-member') group.ids=group.ids.filter(i=>!ids.includes(i))
      else if (b.type==='reorder' && Array.isArray(b.ops)) {
        for (const op of b.ops) {
          group.ids=group.ids.filter(i=>i!==op.id)
          if (op.op==='add' && all.includes(op.id)) group.ids.push(op.id)
        }
      } else return {error:'请在团队成员页配置派工角色'}
      await tx.query(`INSERT INTO kv (project_id,key,value) VALUES ($1,'groups',$2)
        ON CONFLICT (project_id,key) DO UPDATE SET value=EXCLUDED.value`,[p.projectId,JSON.stringify(groups)])
      await tx.query('UPDATE projects SET version=version+1 WHERE id=$1',[p.projectId])
      return {ok:true}
    })
    ctx.json(result, result.ok ? 200 : 400)
  })
}
