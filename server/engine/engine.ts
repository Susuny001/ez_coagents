/**
 * Engine：领域唯一写入者（上游 src/core/engine.ts 的 Serverless 适配）。
 * 命令在一个事务内改变聚合；副作用通过 Effects 队列在提交后执行。
 * 所有状态持久化在 Neon，进程重启后由 recovery() 恢复。
 */
import type { Db, Tx } from '../db.js'
import type { Config } from '../config.js'
import { ticketStage, type AssignmentRecord, type TicketRow, type ThreadRow, type ThreadState } from './types.js'
import { hashId, isoOf, nowIso, ticketId as mkTicketId, triggerId as mkTriggerId, shortId } from '../util.js'

export interface Incoming {
  source: string
  ext: string
  actorId: string
  actorKind: string
  person: boolean
  text: string
  thread: string                  // 主线程 key
  router?: string
  threadLabel?: string
  threadRef?: { source: string; id: string }
  meta?: Record<string, unknown>
}

export interface DecisionInput {
  judge?: boolean
  triggerIds: string[]
  kind: 'accept' | 'stop' | 'ignore' | 'unavailable'
  member?: string                  // 接单时指派的 worker 成员名
  scope?: string
  title?: string
  reason?: string
}

export interface EngineEvents {
  afterWrite(projectId: string): void
}

export class Engine {
  constructor(private db: Db, private cfg: Config, private events: EngineEvents) {}

  private async bump(tx: Tx, projectId: string): Promise<void> {
    await tx.query('UPDATE projects SET version = version + 1 WHERE id = $1', [projectId])
  }

  /** Source → Trigger：幂等入库、订阅扇出、进入评估队列。 */
  async receive(projectId: string, inc: Incoming): Promise<'stored' | 'duplicate' | 'filtered'> {
    const id = mkTriggerId(projectId, inc.source, inc.ext)
    return this.db.tx(async tx => {
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [projectId + ':' + inc.thread])
      const exists = await tx.query('SELECT id FROM triggers WHERE id = $1', [id])
      if (exists.rowCount != null && exists.rowCount > 0) return 'duplicate'
      await tx.query(
        `INSERT INTO triggers (id, project_id, source, ext_id, actor_id, actor_kind, person, thread_key, text, meta)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [id, projectId, inc.source, inc.ext, inc.actorId, inc.actorKind, inc.person, inc.thread, inc.text, JSON.stringify(inc.meta ?? {})]
      )
      await tx.query(
        `INSERT INTO thread_links (trigger_id, project_id, thread_key, at, person) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT DO NOTHING`,
        [id, projectId, inc.thread, nowIso(), inc.person]
      )
      const thread = await this.loadThread(tx, projectId, inc.thread)
      if (thread === null) {
        await tx.query(
          `INSERT INTO threads (project_id, key, ref_source, ref_id, label, last_at, state) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [projectId, inc.thread, inc.threadRef?.source ?? inc.source, inc.threadRef?.id ?? id, inc.threadLabel ?? '', nowIso(),
           JSON.stringify({ subscriptions: [], queued: [], evaluating: null, expired: 0 } satisfies ThreadState)]
        )
      } else {
        await tx.query('UPDATE threads SET last_at = $1 WHERE project_id = $2 AND key = $3', [nowIso(), projectId, inc.thread])
      }
      await tx.query('INSERT INTO events (project_id, kind, payload) VALUES ($1,$2,$3)',
        [projectId, 'trigger.received', JSON.stringify({ triggerId: id, source: inc.source, actor: inc.actorId, person: inc.person, thread: inc.thread })])
      // 订阅扇出：人的消息恢复已结束工单；其余作为上下文输入
      const t = await this.loadThread(tx, projectId, inc.thread)
      if (inc.router && thread === null) {
        await tx.query("UPDATE threads SET meta=jsonb_build_object('router',$3::text) WHERE project_id=$1 AND key=$2",[projectId,inc.thread,inc.router])
      }
      const subs = t?.state.subscriptions ?? []
      if (subs.length > 0) {
        const tickets = await this.loadTickets(tx, projectId, subs)
        for (const tk of tickets) {
          if (inc.person && tk.ended !== null && tk.ended.outcome !== 'stopped') {
            await this.resumeTicket(tx, tk, id, inc.text, inc.thread)
          } else if (tk.ended === null) {
            const input = { id: shortId('in'), triggerId: id, text: inc.text, person: inc.person, deliveredAt: nowIso() }
            tk.inputs.push(input)
            tk.updated_at = nowIso()
            if (inc.person) {
              tk.latest_report = null
              const assigned = tk.assignments.at(-1)
              if (assigned) assigned.question = undefined
            }
            await this.saveTicket(tx, tk)
            await this.enqueueEffect(tx, projectId, 'delivery', `t:${tk.id}:${input.id}`,
              { ticketId: tk.id, inputId: input.id })
          }
        }
      }
      // 人且已到达工单 → 不再评估；否则进评估队列
      // General discussion goes to peers' inboxes. It never grants a mandate.
      if (inc.thread === 'web:general') {
        await this.enqueueEffect(tx, projectId, 'broadcast', id, {
          triggerId: id, thread: inc.thread, actor: inc.actorId, text: inc.text, sender: inc.meta?.agentId,
        })
      }
      const reachedTicket = inc.thread === 'web:general' || (inc.person && subs.length > 0)
      if (!reachedTicket) {
        await this.queueForEval(tx, projectId, inc.thread, id)
      }
      await this.bump(tx, projectId)
      return 'stored'
    }).then(async r => { if (r === 'stored') await this.events.afterWrite(projectId); return r })
  }

  /** 评估到期线程：开评估并投递候选卡给 Router。 */
  async evaluateDue(projectId: string): Promise<number> {
    const [available] = await this.db.query(
      `SELECT 1 FROM projects p JOIN agents a ON p.id=a.project_id
       WHERE p.id=$1 AND a.role='router' AND a.status='active' AND p.settings->>'paused' IS DISTINCT FROM 'true' LIMIT 1`, [projectId])
    if (!available) return 0
    const threads = await this.db.query<ThreadRow>(
      `SELECT project_id, key, ref_source, ref_id, label, created_at, last_at, state, meta
       FROM threads WHERE project_id = $1 AND jsonb_array_length(state->'queued') > 0`, [projectId])
    let started = 0
    for (const th of threads) {
      const st = th.state
      if (th.meta?.withdrawn) continue
      if (st.evaluating === null && st.queued.length > 0) {
        await this.db.tx(async tx => {
          const cur = await this.loadThread(tx, projectId, th.key)
          if (cur == null || cur.state.evaluating !== null || cur.state.queued.length === 0 || cur.meta.withdrawn) return
          const trigIds = cur.state.queued
          const evalId = shortId('e')
          cur.state.evaluating = {
            id: evalId, deadline: new Date(Date.now() + this.cfg.evalTimeoutMs).toISOString(),
            triggerIds: [...trigIds], primary: trigIds[0],
          }
          cur.state.queued = []
          await tx.query('UPDATE threads SET state = $1 WHERE project_id = $2 AND key = $3',
            [JSON.stringify(cur.state), projectId, th.key])
          await tx.query('INSERT INTO events (project_id, kind, payload) VALUES ($1,$2,$3)',
            [projectId, 'eval.started', JSON.stringify({ evalId, thread: th.key, triggers: trigIds })])
          await this.enqueueEffect(tx, projectId, 'relay', `eval:${evalId}`,
            { target: 'router', evalId, thread: th.key, triggerIds: trigIds })
          await this.bump(tx, projectId)
          started++
        })
      }
    }
    if (started > 0) await this.events.afterWrite(projectId)
    return started
  }

  /** Return open evaluations to the queue when the project switches routers or pauses. */
  async resetRouting(projectId: string, includePinned=false): Promise<void> {
    await this.db.tx(async tx => {
      // A revoked router can no longer take its pinned candidates. Return only those to default routing.
      await tx.query(`UPDATE threads th SET meta=meta-'router' WHERE project_id=$1
        AND meta->>'router' IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM agents a WHERE a.project_id=th.project_id AND a.status='active'
            AND a.role='router' AND a.name=th.meta->>'router')`,[projectId])
      const pending = await tx.query(`SELECT key, state FROM threads WHERE project_id=$1
        AND state->'evaluating'->>'id' IS NOT NULL AND ($2 OR meta->>'router' IS NULL) ORDER BY key FOR UPDATE`, [projectId,includePinned])
      for (const row of pending.rows) {
        const state = row.state as ThreadState
        const evaluation = state.evaluating!
        state.queued = [...new Set([...evaluation.triggerIds, ...state.queued])]
        state.evaluating = null
        state.expired = 0
        await tx.query('UPDATE threads SET state=$1 WHERE project_id=$2 AND key=$3',
          [JSON.stringify(state), projectId, row.key])
        await tx.query(`UPDATE agent_messages SET read_at=now() WHERE project_id=$1 AND kind='candidate'
          AND payload->>'evalId'=$2 AND read_at IS NULL`, [projectId, evaluation.id])
      }
      if (pending.rowCount) await this.bump(tx, projectId)
    })
  }

  /** Router 的决定：accept 建单派工；stop/ignore/unavailable 记录决定。 */
  async decide(projectId: string, decidedBy: string, input: DecisionInput): Promise<{ ok: boolean; ticketId?: string; error?: string }> {
    const outcome = await this.db.tx(tx=>this.decideTx(tx,projectId,decidedBy,input))
    if (outcome.ok) await this.events.afterWrite(projectId)
    return outcome
  }

  private async decideTx(tx:Tx,projectId:string,decidedBy:string,input:DecisionInput,
    direct?:{creator:string;router?:string;parentId?:string;judge?:boolean}) {
      const trigIds = input.triggerIds
      const triggerRows = trigIds.length > 0
        ? (await tx.query(`SELECT * FROM triggers WHERE project_id = $1 AND id = ANY($2)`, [projectId, trigIds])).rows as Array<Record<string, unknown>>
        : []
      if (triggerRows.length === 0) return { ok: false as const, error: '没有这些触发（可能已被处理）' }
      const threadKey = String(triggerRows[0].thread_key)
      const th = await this.loadThread(tx, projectId, threadKey)
      if (th == null) return { ok: false as const, error: '线程不存在' }
      const eval_ = th.state.evaluating
      if (!eval_ || !trigIds.every(id => eval_.triggerIds.includes(id))) {
        return { ok: false as const, error: '该需求已处理或已失效，请刷新收件箱' }
      }
      const router = (await tx.query(`SELECT a.name,p.settings->>'paused' AS paused
        FROM agents a JOIN projects p ON p.id=a.project_id
        WHERE a.project_id=$1 AND a.role='router' AND a.status='active'
          AND ($2::text IS NULL OR a.name=$2)
        ORDER BY (a.name = p.settings->>'router') DESC NULLS LAST, a.created_at LIMIT 1`, [projectId,th.meta.router??null])).rows[0]
      if (router?.paused === 'true') return {ok:false as const, error:'项目已暂停接单'}
      if (!direct && (!router || decidedBy !== 'router:' + router.name)) return {ok:false as const, error:'请由当前总工评估'}
      const decidedTriggers = eval_.triggerIds
      th.state.expired = 0

      const dId = shortId('d')
      let createdTicket: string | null = null
      let assignmentId: string | undefined

      if (input.kind === 'accept') {
        if(input.judge && !(await tx.query('SELECT 1 FROM review_profiles WHERE project_id=$1',[projectId])).rowCount)
          return {ok:false as const,error:'请先在「最终交付审查」设置项目规则'}
        const originals = (await tx.query('SELECT * FROM triggers WHERE project_id=$1 AND id=ANY($2) ORDER BY at, id', [projectId, decidedTriggers])).rows
        const first = originals.find(row => row.id === eval_.primary) ?? originals[0]
        const memberName = await this.pickMember(tx, projectId, input.member ?? null)
        if (memberName === null) return { ok: false as const, error: '请先接入可用的 Worker，再指派执行者' }
        const tid = mkTicketId(threadKey)
        const t: TicketRow = {
          id: tid, project_id: projectId,
          title: input.title ?? (String(first.text ?? '').slice(0, 60) || `工单 ${threadKey}`),
          created_at: nowIso(), updated_at: nowIso(), ended: null,
          mandate: {
            strength: (first.person === true) ? 'explicit' : 'inferred',
            scope: input.scope ?? '单条消息请求的完整执行',
            basis: { via: 'addressed' },
            actor: { source: String(first.source ?? ''), id: String(first.actor_id ?? '') },
            policyVersion: 'v1',
            router: direct?.router ?? (router?.name as string|undefined),
            judge:input.judge===true,
            ...direct,
          },
          channels: [{ source: String(first.source), thread: threadKey }],
          follows: [], inputs: originals.map(row => ({
            id:shortId('in'), triggerId:String(row.id), person:row.person === true, text:String(row.text),
          })), assignments: [], delivery: null, latest_report: null,
        }
        const agentRow = await tx.query(`SELECT a.id, a.name FROM agents a JOIN members m ON m.agent_id = a.id
          WHERE m.project_id = $1 AND m.display_name = $2 AND a.status = 'active'`, [projectId, memberName])
        const assignment: AssignmentRecord = {
          id: shortId('a'), member: memberName,
          agentId: agentRow.rows.length > 0 ? String((agentRow.rows[0] as Record<string, unknown>).id) : null,
          state: 'pending', launches: 0,
        }
        t.assignments.push(assignment)
        assignmentId=assignment.id
        await tx.query(
          `INSERT INTO tickets (id, project_id, title, mandate, channels, follows, inputs, assignments, latest_report)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [tid, projectId, t.title, JSON.stringify(t.mandate), JSON.stringify(t.channels),
           JSON.stringify(t.follows), JSON.stringify(t.inputs), JSON.stringify(t.assignments), null]
        )
        await tx.query('INSERT INTO decisions (id, project_id, thread_key, kind, trigger_ids, ticket_id, reason, decided_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
          [dId, projectId, threadKey, 'accept', JSON.stringify(decidedTriggers), tid,
           JSON.stringify([{ code: 'accepted', text: input.reason ?? 'Router 接单' }]), decidedBy])
        // 订阅：该线程后续消息扇出到此工单
        if (th.state.subscriptions.includes(tid) === false) th.state.subscriptions.push(tid)
        if (th.state.evaluating != null && th.state.evaluating.triggerIds.every(x => decidedTriggers.includes(x))) th.state.evaluating = null
        await tx.query('UPDATE threads SET state = $1 WHERE project_id = $2 AND key = $3',
          [JSON.stringify(th.state), projectId, threadKey])
        await tx.query('INSERT INTO events (project_id, kind, payload) VALUES ($1,$2,$3)',
          [projectId, 'ticket.created', JSON.stringify({ ticketId: tid, thread: threadKey, member: memberName })])
        await this.enqueueEffect(tx, projectId, 'launch', `t:${tid}`, { ticketId: tid, assignmentId: assignment.id })
        await this.queueReply(tx, projectId, tid, 'acknowledgement', threadKey, `已接单：${t.title}，指派给 ${memberName}。`)
        createdTicket = tid
      } else {
        const kind = input.kind
        await tx.query('INSERT INTO decisions (id, project_id, thread_key, kind, trigger_ids, reason, decided_by) VALUES ($1,$2,$3,$4,$5,$6,$7)',
          [dId, projectId, threadKey, kind, JSON.stringify(decidedTriggers),
            JSON.stringify([{ code: kind, text: input.reason ?? '' }]), decidedBy])
        if (th.state.evaluating != null && th.state.evaluating.triggerIds.every(x => decidedTriggers.includes(x))) th.state.evaluating = null
        if (kind === 'stop' || kind === 'unavailable') {
          th.state.queued = []
          th.state.expired = 0
        }
        await tx.query('UPDATE threads SET state = $1 WHERE project_id = $2 AND key = $3',
          [JSON.stringify(th.state), projectId, threadKey])
        if (kind === 'stop') {
          await this.queueReply(tx, projectId, null, 'answer', threadKey, `Router 停止此线程上的新工作：${input.reason ?? ''}`)
        }
      }
      await tx.query(`UPDATE agent_messages SET read_at=now() WHERE project_id=$1 AND kind='candidate'
        AND payload->>'evalId'=$2 AND read_at IS NULL`, [projectId, eval_.id])
      await this.bump(tx, projectId)
      return { ok: true as const, ticketId: createdTicket ?? undefined, assignmentId, assignee:input.member }
  }

  // Issue a mandate without a pre-existing candidate. The normal decision, event and
  // effect writers still run, inside the same transaction as the idempotency receipt.
  async createTicket(pid:string, actor:{name:string;role:string;id:string},
    b:{title?:string;scope?:string;member?:string;parentId?:string;requestId?:string;router?:string;judge?:boolean}){
    const title=String(b.title??'').trim(), scope=String(b.scope??'').trim(), member=String(b.member??'').trim()
    const key=String(b.requestId??'').trim(),parentId=String(b.parentId??'').trim()
    const reject=(error:string)=>({ok:false,error})
    if(!title||!scope||!member||!key||title.length>240||scope.length>12000||key.length>150)
      return reject('请填写标题、范围、执行者和唯一 requestId')
    const who=actor.role+':'+actor.id
    const fingerprint=hashId(title,scope,member,parentId,String(b.router??''),String(b.judge===true))
    const result=await this.db.tx(async tx=>{
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))',[pid+who+key])
      const prior=(await tx.query('SELECT * FROM dispatch_receipts WHERE project_id=$1 AND actor=$2 AND request_id=$3',[pid,who,key])).rows[0]
      if(prior) return prior.fingerprint===fingerprint?{...(prior.result as object),ok:true,replayed:true}:reject('此请求键已用于另一项任务')
      const settings=(await tx.query("SELECT settings FROM projects WHERE id=$1",[pid])).rows[0]?.settings as Record<string,unknown>
      if(settings.paused===true)return reject('项目已暂停接单')
      if(!await this.pickMember(tx,pid,member))return reject('请选择本项目有效的执行者')
      const parent=parentId?await this.loadTicket(tx,pid,parentId):null
      if(parentId&&(!parent||parent.ended||parent.mandate.parentId))return reject('请选择未结束的一级工单')
      let router=actor.role==='router'?actor.name:parent?.mandate.router||b.router
      if(actor.role==='worker'){
        const assignment=parent?.assignments.at(-1)
        if(!parent||assignment?.agentId!==actor.id||assignment.state!=='running')return reject('组长仅能拆分自己已认领的一级工单')
        const allowed=await tx.query(`SELECT 1 FROM agents WHERE project_id=$1 AND name=$2 AND profile->>'manager'=$3 AND status='active'`,[pid,member,actor.name])
        if(!allowed.rowCount)return reject('只能派给负责人指定的直属下级')
      }else if(actor.role!=='router'&&actor.role!=='human')return reject('无派单权限')
      if(actor.role==='router'&&parent?.mandate.router&&parent.mandate.router!==actor.name)return reject('这项任务由其他总工负责')
      if(router && !(await tx.query("SELECT 1 FROM agents WHERE project_id=$1 AND role='router' AND status='active' AND name=$2",[pid,router])).rowCount)
        return reject('总工已停用，请重新选择')
      if(b.judge===true && !(await tx.query('SELECT 1 FROM review_profiles WHERE project_id=$1',[pid])).rowCount)return reject('请先在「最终交付审查」设置项目规则')
      const threadId='web:dispatch:'+shortId('th'),triggerId=mkTriggerId(pid,'dispatch',threadId)
      const state:ThreadState={subscriptions:[],expired:0,queued:[],evaluating:{id:shortId('e'),primary:triggerId,triggerIds:[triggerId],deadline:nowIso()}}
      const source=actor.role==='human'?'web':'agent'
      await tx.query(`INSERT INTO threads(project_id,key,ref_source,ref_id,label,last_at,state,meta)
        VALUES ($1,$2,$3,$4,$5,now(),$6,$7)`,[pid,threadId,source,triggerId,title,JSON.stringify(state),JSON.stringify({router})])
      await tx.query(`INSERT INTO triggers(id,project_id,source,ext_id,actor_id,actor_kind,person,thread_key,text)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$4,$8)`,[triggerId,pid,source,threadId,actor.name,actor.role==='human'?'human':'agent',actor.role==='human',scope])
      await tx.query('INSERT INTO thread_links(trigger_id,project_id,thread_key,at,person) VALUES ($1,$2,$3,now(),$4)',[triggerId,pid,threadId,actor.role==='human'])
      await tx.query("INSERT INTO events(project_id,kind,payload) VALUES ($1,'trigger.received',$2)",[pid,JSON.stringify({triggerId,thread:threadId,actor:actor.name})])
      const r=await this.decideTx(tx,pid,actor.role+':'+actor.name,{kind:'accept',title,scope,member,triggerIds:[triggerId]},
        {creator:actor.name,...(router?{router}:{}),parentId:parentId||undefined,judge:b.judge===true})
      if(!r.ok)throw new Error(r.error)
      if(parent){
        parent.latest_report=null
        parent.updated_at=nowIso()
        await this.saveTicket(tx,parent)
        await this.noticeWorkers(tx,pid,parent.id,'新增子任务 '+r.ticketId+' · '+title+' → '+member)
      }
      const receipt={...r,triggerId,threadId,requestId:key}
      await tx.query('INSERT INTO dispatch_receipts(project_id,actor,request_id,fingerprint,result) VALUES ($1,$2,$3,$4,$5)',[pid,who,key,fingerprint,JSON.stringify(receipt)])
      return receipt
    })
    if(result.ok)this.events.afterWrite(pid)
    return result
  }

  async routeRequest(pid:string,key:string,router:string,withdraw:boolean){
    const result=await this.db.tx(async tx=>{
      const th=await this.loadThread(tx,pid,key)
      if(!th||th.meta.withdrawn||(!th.state.evaluating&&!th.state.queued.length))return {ok:false,error:'需求已处理，请在工单内操作'}
      if(!withdraw&&!(await tx.query("SELECT 1 FROM agents WHERE project_id=$1 AND name=$2 AND status='active' AND role='router'",[pid,router])).rowCount)
        return {ok:false,error:'请选择有效总工'}
      const ev=th.state.evaluating
      if(ev)await tx.query("UPDATE agent_messages SET read_at=now() WHERE project_id=$1 AND kind='candidate' AND payload->>'evalId'=$2 AND read_at IS NULL",[pid,ev.id])
      th.state.queued=withdraw?[]:[...new Set([...(ev?.triggerIds??[]),...th.state.queued])]
      th.state.evaluating=null
      th.state.expired=0
      if(withdraw)th.meta.withdrawn=true
      else th.meta.router=router
      await tx.query('UPDATE threads SET state=$1,meta=$2 WHERE project_id=$3 AND key=$4',[JSON.stringify(th.state),JSON.stringify(th.meta),pid,key])
      await tx.query('INSERT INTO events(project_id,kind,payload) VALUES ($1,$2,$3)',[pid,withdraw?'request.withdrawn':'request.routed',JSON.stringify({thread:key,router})])
      await this.bump(tx,pid)
      return {ok:true}
    })
    if(result.ok&&!withdraw)await this.evaluateDue(pid)
    return result
  }

  private async deliveryBlock(tx:Tx,t:TicketRow){
    if((await tx.query(`SELECT 1 FROM tickets WHERE project_id=$1 AND mandate->>'parentId'=$2 AND ended IS NULL LIMIT 1`,[t.project_id,t.id])).rowCount)
      return '请先完成并验收子任务'
    if(t.mandate.judge){
      const run=(await tx.query(`SELECT r.revision FROM review_links l JOIN review_runs r ON l.run_id=r.id
        JOIN review_profiles p ON p.project_id=r.project_id AND p.generation=r.generation
        WHERE r.project_id=$1 AND l.ticket_id=$2 AND jsonb_array_length(p.checks)>0
          AND (SELECT count(*) FROM review_checks c WHERE c.run_id=r.id AND c.status='passed')=jsonb_array_length(p.checks)
        FOR SHARE OF p,r`,[t.project_id,t.id])).rows[0]
      if(!run)return '本工单关联的提交必须通过本项目全部最终交付审查'
    }
    return null
  }


  /** Worker 认领派工（assignmentStarted）。 */
  async assignmentAck(projectId: string, agentId: string, assignmentId: string): Promise<{ ok: boolean; error?: string }> {
    const r = await this.mutateTicketByAssignment(projectId, assignmentId, (t, a) => {
      if (a.agentId !== agentId || a.state === 'ended') return { ok: false as const, error: '这张派工不指派给你' }
      a.state = 'running'
      a.startedAt ??= nowIso()
      a.interrupted = undefined
      a.recoveryNote = undefined
      void t
      return null
    })
    if (r.ok) {
      await this.recordEvent(projectId, 'assignment.started', { assignmentId })
      await this.events.afterWrite(projectId)
    }
    return r
  }

  /** Worker 读取输入（inputsRead）。 */
  async inputsRead(projectId: string, agentId: string, ticketId: string, inputIds: string[]): Promise<{ ok: boolean; error?: string }> {
    const r = await this.mutateTicket(projectId, ticketId, t => {
      if (!t.assignments.some(a => a.agentId === agentId && a.state !== 'ended')) return '当前派工不属于你'
      let n = 0
      for (const inp of t.inputs) if (inputIds.includes(inp.id) && inp.readAt == null) { inp.readAt = nowIso(); n++ }
      if (n === 0) return '没有待读的输入'
      return null
    })
    if (r.ok) await this.events.afterWrite(projectId)
    return r
  }

  /** Worker 报告（Report）。ready/无跟随线程 → 待验收；blocked+question → 待人工。 */
  async report(projectId: string, agentId: string, ticketId: string,
    state: 'progress' | 'waiting' | 'ready' | 'blocked' | 'failed' | 'dropped', summary: string, question?: string,progress?:number):
    Promise<{ ok: boolean; error?: string }> {
    return this.mutateTicket(projectId, ticketId, async (t, tx) => {
      const a = [...t.assignments].reverse().find(x => x.state !== 'ended')
      if (a == null) return '工单没有进行中的派工'
      if (a.agentId !== agentId || a.state === 'ended') return '这张派工不指派给你'
      if (a.state !== 'running') return '请先认领派工'
      if (!summary.trim()) return '请填写报告内容'
      a.interrupted = false
      a.recoveryNote = undefined
      if (state==='ready'||state==='dropped') {
        const reason = await this.deliveryBlock(tx,t)
        if(reason) return reason
      }
      if(progress!==undefined){
        if(!Number.isInteger(progress)||progress<0||progress>100)return '进度应为 0 到 100 的整数'
        t.mandate.progress=progress
      }
      a.report = { state, summary, at: nowIso() }
      a.question = question
      t.latest_report = { ...a.report, ...(question != null ? { question } : {}) }
      t.updated_at = nowIso()
      if (state === 'dropped') {
        a.state = 'ended'; a.endedAt = nowIso()
        t.ended = { at: nowIso(), outcome: 'dropped', reason: summary }
      }
      // Commit the report, activity and any notification together, including on process restart.
      await tx.query('INSERT INTO events (project_id,kind,payload) VALUES ($1,$2,$3)',
        [projectId,'report.recorded',JSON.stringify({ticketId,state,progress,actor:a.member,assignmentId:a.id,summary:summary.slice(0,2000)})])
      const attention = question != null || state === 'blocked' || state === 'failed'
      if (attention) await this.queueReply(tx, projectId, ticketId, 'attention', t.channels[0]?.thread ?? '', question ?? `工单受阻：${summary}`)
      if (attention || state === 'ready') await this.enqueueEffect(tx, projectId, 'relay', `report:${ticketId}:${a.report.at}`,
        { target: 'router', router:t.mandate.router, report: { ticketId, state, summary, question } })
      return null
    })
  }

  /** Agent 讨论消息 → 触发（A2A 通信）。 */
  async agentMessage(projectId: string, agentId: string, text: string, threadKey?: string):
    Promise<{ ok: boolean; thread: string; triggerId: string }> {
    const ag = await this.db.query(`SELECT a.name FROM agents a WHERE a.id = $1 AND a.project_id = $2 AND a.status='active'`, [agentId, projectId])
    if (ag.length === 0) throw new Error('agent 不存在或已吊销')
    const name = String((ag[0] as Record<string, unknown>).name)
    const thread = threadKey ?? 'web:general'
    const ext = shortId('m') + ':' + agentId.slice(0, 8)
    await this.ensureThread(projectId, thread, { source: 'web', id: thread })
    await this.receive(projectId, {
      source: 'agent', ext,
      actorId: name, actorKind: 'agent', person: false, text, thread,
      threadLabel: '项目讨论', meta: { agentId },
    })
    return { ok: true, thread, triggerId: mkTriggerId(projectId, 'agent', ext) }
  }

  /** Worker 交回触发（handback）：该工单不再决定它，重新评估。 */
  async handback(projectId: string, agentId: string, ticketId: string, triggerId: string, reason: string):
    Promise<{ ok: boolean; queued: boolean; error?: string }> {
    let queued = false
    const r = await this.mutateTicket(projectId, ticketId, t => {
      const a = [...t.assignments].reverse().find(x => x.state !== 'ended')
      if (!a || a.agentId !== agentId || !t.inputs.some(i => i.triggerId === triggerId)) return '当前派工不指派给你'
      // 标记触发 handback；重新排队评估
      return null
    })
    if (r.ok) {
      await this.db.tx(async tx => {
        const th = await this.loadThreadByTrigger(tx, projectId, triggerId)
        if (th != null) {
          th.state.queued = [...new Set([...th.state.queued, triggerId])]
          await tx.query('UPDATE threads SET state = $1 WHERE project_id = $2 AND key = $3', [JSON.stringify(th.state), projectId, th.key])
          queued = true
          await this.bump(tx, projectId)
        }
      })
      await this.events.afterWrite(projectId)
    }
    return { ok: r.ok, queued, error: r.error }
  }

  async transfer(projectId: string, agentId: string, ticketId: string, toMember: string) {
    if (!toMember) return {ok:false, error:'请指定接收工单的 Worker'}
    return this.reassign(projectId, ticketId, agentId, toMember)
  }

  async personRetry(projectId: string, ticketId: string, member?:string) {
    return this.reassign(projectId, ticketId,undefined,member)
  }

  // Validate the replacement before ending the current assignment, in one transaction.
  private async reassign(projectId: string, ticketId: string, from?: string, to?: string) {
    return this.mutateTicket(projectId, ticketId, async (t, tx) => {
      const current = t.assignments.at(-1)
      if (t.ended || !current || current.state === 'ended') return '没有可重新分派的工单'
      if (from && current.agentId !== from) return '当前派工不属于你'
      const name = await this.pickMember(tx, projectId, to ?? null)
      if (!name) return '没有可指派的 Worker'
      await this.noticeWorkers(tx,projectId,t.id,'工单已改派，请停止原派工。')
      current.state = 'ended'
      current.endedAt = nowIso()
      await this.launch(tx, t, name)
      await tx.query("INSERT INTO events(project_id,kind,payload) VALUES ($1,'ticket.reassigned',$2)",[projectId,JSON.stringify({ticketId,member:name,assignmentId:t.assignments.at(-1)?.id})])
      return null
    })
  }

  private async launch(tx: Tx, t: TicketRow, member: string) {
    const agent = (await tx.query("SELECT id FROM agents WHERE project_id=$1 AND name=$2 AND role='worker' AND status='active'", [t.project_id, member])).rows[0]
    if (!agent) throw new Error('执行者不可用')
    const id = shortId('a')
    t.assignments.push({id, member, agentId:String(agent.id), state:'pending', launches:0})
    t.latest_report = null
    delete t.mandate.progress
    t.delivery = null
    t.updated_at = nowIso()
    await this.enqueueEffect(tx, t.project_id, 'launch', `t:${t.id}:${id}`, { ticketId:t.id, assignmentId:id })
  }

  /** A clarification or request for revision returns to the same worker. */
  async personAnswer(projectId: string, ticketId: string, text: string) {
    return this.mutateTicket(projectId, ticketId, async (t, tx) => {
      const a = t.assignments.at(-1)
      if (t.ended || !a || a.state === 'ended') return '当前工单已结束'
      if (!(await tx.query("SELECT 1 FROM agents WHERE project_id=$1 AND id=$2 AND status='active'", [projectId,a.agentId])).rowCount)
        return '当前执行者已停用，请先重新派工'
      const inputId = shortId('in')
      await tx.query("INSERT INTO events(project_id,kind,payload) VALUES ($1,'ticket.answer',$2)",[projectId,JSON.stringify({ticketId,summary:text.slice(0,2000)})])
      t.inputs.push({id:inputId, text, person:true, deliveredAt:nowIso()})
      a.question = undefined
      t.latest_report = null
      t.updated_at = nowIso()
      await this.enqueueEffect(tx, projectId, 'delivery', `t:${ticketId}:${inputId}`, {ticketId, inputId})
      return null
    })
  }

  async personStop(projectId: string, ticketId: string, reason: string) {
    return this.closeTicket(projectId, ticketId, 'stopped', 'person', reason)
  }

  async approve(projectId: string, ticketId: string, by: string, reportAt: string) {
    return this.closeTicket(projectId, ticketId, 'approved', by, '人工验收通过', reportAt)
  }

  private async closeTicket(projectId: string, ticketId: string, outcome: string, by: string, reason: string, reportAt?: string) {
    return this.mutateTicket(projectId, ticketId, async (t, tx) => {
      if (t.ended) return '工单已结束'
      if (outcome==='stopped') {
        const children=await tx.query("SELECT * FROM tickets WHERE project_id=$1 AND mandate->>'parentId'=$2 AND ended IS NULL FOR UPDATE",[projectId,ticketId])
        for(const row of children.rows){
          const child=this.parseTicket(row)
          await this.noticeWorkers(tx,projectId,child.id,'上级工单撤回，请停止工作。')
          child.ended={at:nowIso(),outcome,by,reason:'上级工单已撤回'}
          child.updated_at=nowIso()
          for(const a of child.assignments)if(a.state!=='ended'){a.state='ended';a.endedAt=nowIso()}
          await this.saveTicket(tx,child)
          await tx.query("INSERT INTO events(project_id,kind,payload) VALUES ($1,'ticket.ended',$2)",[projectId,JSON.stringify({ticketId:child.id,outcome,by})])
        }
      }
      if (outcome === 'approved') {
        const reason=await this.deliveryBlock(tx,t)
        if(reason)return reason
        if (t.latest_report?.state !== 'ready' || reportAt !== t.latest_report.at) return '交付内容有变化，请刷新后再验收'
        await this.queueReply(tx, projectId, ticketId, 'result', t.channels[0]?.thread ?? '', t.latest_report.summary)
      }
      await this.noticeWorkers(tx, projectId, ticketId, reason)
      t.ended = { at: nowIso(), outcome, reason, by }
      t.updated_at = nowIso()
      for (const a of t.assignments) if (a.state !== 'ended') { a.state = 'ended'; a.endedAt = nowIso() }
      await tx.query('INSERT INTO events (project_id, kind, payload) VALUES ($1,$2,$3)',
        [projectId, 'ticket.ended', JSON.stringify({ticketId, outcome, by})])
      return null
    })
  }

  /** 人请 Router 重新判断某个触发。 */
  async reevaluate(projectId: string, triggerId: string): Promise<{ ok: boolean }> {
    await this.db.tx(async tx => {
      const th = await this.loadThreadByTrigger(tx, projectId, triggerId)
      if (th != null) {
        if (th.meta.withdrawn || th.state.evaluating?.triggerIds.includes(triggerId)) return
        if ((await tx.query("SELECT 1 FROM decisions WHERE project_id=$1 AND kind='accept' AND trigger_ids ? $2", [projectId, triggerId])).rowCount) return
        th.state.queued = [...new Set([...th.state.queued, triggerId])]
        await tx.query('UPDATE threads SET state = $1 WHERE project_id = $2 AND key = $3', [JSON.stringify(th.state), projectId, th.key])
        await this.bump(tx, projectId)
      }
    })
    await this.events.afterWrite(projectId)
    return { ok: true }
  }

  /** 绑定线程（如 worker 开的 PR 线程）。 */
  async bindThread(projectId: string, agentId: string, ticketId: string, threadKey: string, own: boolean, label?: string):
    Promise<{ ok: boolean; error?: string }> {
    const r = await this.mutateTicket(projectId, ticketId, t => {
      if (!threadKey || !t.assignments.some(a => a.agentId === agentId && a.state !== 'ended')) return '请检查线程和当前派工'
      if (t.follows.some(f => f.thread === threadKey)) return null
      t.follows.push(own ? { thread: threadKey, own: true } : { thread: threadKey })
      t.updated_at = nowIso()
      return null
    })
    if (r.ok) {
      await this.db.tx(async tx => {
        await this.ensureThreadTx(tx, projectId, threadKey, { source: 'github', id: threadKey }, label ?? threadKey)
        const th = await this.loadThread(tx, projectId, threadKey)
        if (th != null && !th.state.subscriptions.includes(ticketId)) {
          th.state.subscriptions.push(ticketId)
          await tx.query('UPDATE threads SET state = $1 WHERE project_id = $2 AND key = $3', [JSON.stringify(th.state), projectId, threadKey])
        }
        await this.bump(tx, projectId)
      })
      await this.events.afterWrite(projectId)
    }
    return r
  }

  /** 线程关闭（PR 合并/关闭）：跟随它的工单随之结束。 */
  async threadClosed(projectId: string, threadKey: string, outcome: string): Promise<void> {
    await this.db.tx(async tx => {
      const th = await this.loadThread(tx, projectId, threadKey)
      if (th == null) return
      const tickets = await this.loadTickets(tx, projectId, th.state.subscriptions)
      for (const t of tickets) {
        if (t.ended !== null) continue
        const f = t.follows.find(x => x.thread === threadKey)
        if (f != null) f.closed = { at: nowIso(), outcome }
        const pending = t.follows.filter(x => x.closed == null)
        if (pending.length === 0 && !t.mandate.judge && !await this.deliveryBlock(tx,t)) {
          t.ended = { at: nowIso(), outcome, reason: '线程关闭' }
          t.updated_at = nowIso()
          for (const a of t.assignments) if (a.state !== 'ended') { a.state = 'ended'; a.endedAt = nowIso() }
          await tx.query('INSERT INTO events (project_id, kind, payload) VALUES ($1,$2,$3)',
            [projectId, 'ticket.ended', JSON.stringify({ ticketId: t.id, outcome, via: 'threadClosed' })])
        }
        await this.saveTicket(tx, t)
      }
      await this.bump(tx, projectId)
    })
    await this.events.afterWrite(projectId)
  }

  /** 服务重启恢复：运行中的派工标记中断 + 恢复注记，投递恢复通告。 */
  async recovery(projectId: string): Promise<number> {
    let n = 0
    const tickets = await this.db.query<TicketRow>(
      `SELECT id, project_id, title, created_at, updated_at, ended, mandate, channels, follows, inputs, assignments, delivery, latest_report
       FROM tickets WHERE project_id = $1 AND ended IS NULL`, [projectId])
    for (const t of tickets) {
      const a = [...t.assignments].reverse().find(x => x.state === 'running')
      if (!a || a.interrupted || ticketStage(t)?.stage === 'person') continue
      const result = await this.mutateTicket(projectId, t.id, async (tk, tx) => {
        const cur = tk.assignments.at(-1)
        if (!cur || cur.id !== a.id || cur.state !== 'running' || cur.interrupted || ticketStage(tk)?.stage === 'person') return '跳过'
        cur.interrupted = true
        cur.recoveryNote = '服务重启中断，请恢复执行。如无法恢复请报告 blocked'
        if (cur.agentId) {
          await tx.query(`INSERT INTO agent_messages (project_id, agent_id, kind, payload) VALUES ($1,$2,$3,$4)`,
            [projectId, cur.agentId, 'notice', JSON.stringify({ kind:'recovery', ticketId:t.id, assignmentId:cur.id,
              note:`工单「${t.title}」因服务重启中断，请读取工单状态恢复执行。` })])
        }
        return null
      })
      if (result.ok) n++
    }
    if (n > 0) {
      await this.recordEvent(projectId, 'recovery.completed', { interrupted: n })
      await this.events.afterWrite(projectId)
    }
    return n
  }

  // ─── 内部工具 ───

  private async queueForEval(tx: Tx, projectId: string, threadKey: string, triggerId: string): Promise<void> {
    const th = await this.loadThread(tx, projectId, threadKey)
    if (th == null) return
    th.state.queued = [...new Set([...th.state.queued, triggerId])]
    await tx.query('UPDATE threads SET state = $1 WHERE project_id = $2 AND key = $3', [JSON.stringify(th.state), projectId, threadKey])
  }

  private async resumeTicket(tx: Tx, t: TicketRow, triggerId: string, text: string, thread: string): Promise<void> {
    const member = await this.pickMember(tx, t.project_id, t.assignments.at(-1)?.member ?? null)
      ?? await this.pickMember(tx, t.project_id, null)
    if (!member) {
      await this.queueForEval(tx, t.project_id, thread, triggerId)
      return
    }
    await this.launch(tx, t, member)
    t.ended = null
    t.updated_at = nowIso()
    t.inputs.push({ id: shortId('in'), triggerId, text, person: true, deliveredAt: nowIso() })
    await this.saveTicket(tx, t)
    await tx.query('INSERT INTO events (project_id, kind, payload) VALUES ($1,$2,$3)',
      [t.project_id, 'ticket.resumed', JSON.stringify({ ticketId: t.id, triggerId })])
    await this.queueReply(tx, t.project_id, t.id, 'answer', t.channels[0]?.thread ?? '', '工单已恢复（授权仍然有效）。')
    const a = [...t.assignments].reverse().find(x => x.state !== 'ended')
    if (a != null && a.agentId != null) {
      await tx.query(`INSERT INTO agent_messages (project_id, agent_id, kind, payload) VALUES ($1,$2,'input',$3)`,
        [t.project_id, a.agentId, JSON.stringify({ ticketId: t.id, text: '工单恢复，继续执行', at: nowIso() })])
    }
  }

  private async pickMember(tx: Tx, projectId: string, preferred: string | null): Promise<string | null> {
    if (preferred != null) {
      const rows = await tx.query(
        `SELECT m.display_name FROM members m LEFT JOIN agents a ON a.member_id = m.id
         WHERE m.project_id = $1 AND m.display_name = $2 AND m.suspended = false AND a.status='active' AND a.role='worker'`,
        [projectId, preferred])
      if (rows.rows.length > 0) return preferred
      return null
    }
    // 负载最少优先的 worker
    const rows = await tx.query(
      `SELECT m.display_name FROM members m LEFT JOIN agents a ON a.member_id = m.id
       WHERE m.project_id = $1 AND m.role='worker' AND m.suspended = false AND a.status='active'`, [projectId])
    if (rows.rows.length === 0) return null
    const load = new Map<string, number>()
    for (const r of rows.rows as Array<Record<string, unknown>>) load.set(String(r.display_name), 0)
    const busy = await tx.query(`SELECT title, assignments FROM tickets WHERE project_id = $1 AND ended IS NULL`, [projectId])
    for (const row of busy.rows as Array<{ assignments: Array<{ member: string; state: string }> }>) {
      for (const a of row.assignments ?? []) {
        if (a.state !== 'ended' && load.has(a.member)) load.set(a.member, (load.get(a.member) ?? 0) + 1)
      }
    }
    return [...load.entries()].sort((x, y) => x[1] - y[1])[0]?.[0] ?? null
  }

  private async queueReply(tx: Tx, projectId: string, ticketId: string | null,
    kind: 'acknowledgement' | 'answer' | 'result' | 'attention', thread: string, text: string): Promise<void> {
    const id = 'o-' + hashId(projectId, ticketId ?? 'none', kind, text, Date.now().toString()).slice(0, 16)
    await tx.query(
      `INSERT INTO outbox (id, project_id, ticket_id, kind, channel, text) VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (id) DO NOTHING`,
      [id, projectId, ticketId, kind, JSON.stringify({ source: 'web', thread }), text])
    await this.enqueueEffect(tx, projectId, 'reply', `o:${id}`, { outboxId: id })
  }

  private async noticeWorkers(tx: Tx, projectId: string, ticketId: string, text: string): Promise<void> {
    const t = await this.loadTicket(tx, projectId, ticketId)
    if (t == null) return
    for (const a of t.assignments) {
      if (a.state !== 'ended' && a.agentId != null) {
        await tx.query(`INSERT INTO agent_messages (project_id, agent_id, kind, payload) VALUES ($1,$2,'notice',$3)`,
          [projectId, a.agentId, JSON.stringify({ ticketId, text })])
      }
    }
  }

  private async enqueueEffect(tx: Tx, projectId: string, kind: string, key: string, payload: Record<string, unknown>): Promise<void> {
    await tx.query(
      `INSERT INTO effects (project_id, kind, key, payload) VALUES ($1,$2,$3,$4)
       ON CONFLICT (project_id, kind, key) DO UPDATE SET payload = EXCLUDED.payload, due_at = now()`,
      [projectId, kind, key, JSON.stringify(payload)])
  }

  private async loadThread(tx: Tx, projectId: string, key: string): Promise<ThreadRow | null> {
    const rows = await tx.query(
      `SELECT project_id, key, ref_source, ref_id, label, created_at, last_at, state, meta FROM threads WHERE project_id = $1 AND key = $2 FOR UPDATE`,
      [projectId, key])
    return rows.rows.length > 0 ? this.parseThread(rows.rows[0]) : null
  }

  private async loadThreadByTrigger(tx: Tx, projectId: string, triggerId: string): Promise<ThreadRow | null> {
    const rows = await tx.query(
      `SELECT t.* FROM threads t WHERE t.project_id = $1 AND t.key = (SELECT thread_key FROM triggers WHERE id = $2 AND project_id=$1) FOR UPDATE`,
      [projectId, triggerId])
    return rows.rows.length > 0 ? this.parseThread(rows.rows[0]) : null
  }

  private parseThread(r: Record<string, unknown>): ThreadRow {
    const state = (r.state ?? {}) as ThreadState
    return {
      project_id: String(r.project_id), key: String(r.key), ref_source: String(r.ref_source),
      ref_id: String(r.ref_id), label: String(r.label ?? ''), created_at: isoOf(r.created_at),
      last_at: r.last_at == null ? null : isoOf(r.last_at),
      state: { subscriptions: state.subscriptions ?? [], queued: state.queued ?? [], evaluating: state.evaluating ?? null, expired: state.expired ?? 0 },
      meta: (r.meta ?? {}) as Record<string, unknown>,
    }
  }

  private async loadTicket(tx: Tx, projectId: string, id: string): Promise<TicketRow | null> {
    const rows = await tx.query(
      `SELECT id, project_id, title, created_at, updated_at, ended, mandate, channels, follows, inputs, assignments, delivery, latest_report
       FROM tickets WHERE project_id = $1 AND id = $2 FOR UPDATE`, [projectId, id])
    return rows.rows.length > 0 ? this.parseTicket(rows.rows[0]) : null
  }

  private async loadTickets(tx: Tx, projectId: string, ids: string[]): Promise<TicketRow[]> {
    if (ids.length === 0) return []
    const rows = await tx.query(
      `SELECT id, project_id, title, created_at, updated_at, ended, mandate, channels, follows, inputs, assignments, delivery, latest_report
       FROM tickets WHERE project_id = $1 AND id = ANY($2) ORDER BY id FOR UPDATE`, [projectId, ids])
    return rows.rows.map(r => this.parseTicket(r))
  }

  parseTicket(r: Record<string, unknown>): TicketRow {
    return {
      id: String(r.id), project_id: String(r.project_id), title: String(r.title),
      created_at: isoOf(r.created_at), updated_at: isoOf(r.updated_at),
      ended: (r.ended ?? null) as TicketRow['ended'],
      mandate: (r.mandate ?? {}) as TicketRow['mandate'],
      channels: (r.channels ?? []) as TicketRow['channels'],
      follows: (r.follows ?? []) as TicketRow['follows'],
      inputs: (r.inputs ?? []) as TicketRow['inputs'],
      assignments: (r.assignments ?? []) as TicketRow['assignments'],
      delivery: (r.delivery ?? null) as TicketRow['delivery'],
      latest_report: (r.latest_report ?? null) as TicketRow['latest_report'],
    }
  }

  private async saveTicket(tx: Tx, t: TicketRow): Promise<void> {
    // Superseded and acknowledged assignments must disappear from the worker inbox atomically.
    const current = t.assignments.at(-1)
    await tx.query(`UPDATE agent_messages SET read_at=now()
      WHERE project_id=$1 AND read_at IS NULL AND kind='assignment'
        AND payload->>'ticketId'=$2 AND payload->>'assignmentId' IS DISTINCT FROM $3`,
      [t.project_id, t.id, current?.state === 'pending' ? current.id : null])
    await tx.query(
      `UPDATE tickets SET title=$1, updated_at=$2, ended=$3, mandate=$4, channels=$5, follows=$6, inputs=$7, assignments=$8, delivery=$9, latest_report=$10
       WHERE id = $11`,
      [t.title, t.updated_at,
       t.ended == null ? null : JSON.stringify(t.ended),
       JSON.stringify(t.mandate), JSON.stringify(t.channels),
       JSON.stringify(t.follows), JSON.stringify(t.inputs), JSON.stringify(t.assignments),
       t.delivery == null ? null : JSON.stringify(t.delivery),
       t.latest_report == null ? null : JSON.stringify(t.latest_report),
       t.id])
  }

  private async mutateTicket(projectId: string, ticketId: string,
    fn: (t: TicketRow, tx: Tx) => string | null | Promise<string | null>): Promise<{ ok: boolean; error?: string }> {
    const out = await this.db.tx(async tx => {
      const t = await this.loadTicket(tx, projectId, ticketId)
      if (t == null) return { ok: false as const, error: '工单不存在' }
      const err = await fn(t, tx)
      if (err != null) return { ok: false as const, error: err }
      await this.saveTicket(tx, t)
      await this.bump(tx, projectId)
      return { ok: true as const }
    })
    if (out.ok) await this.events.afterWrite(projectId)
    return out
  }

  private async mutateTicketByAssignment(projectId: string, assignmentId: string,
    fn: (t: TicketRow, a: AssignmentRecord) => { ok: false; error: string } | null):
    Promise<{ ok: boolean; error?: string }> {
    const out = await this.db.tx(async tx => {
      const rows = await tx.query(
        `SELECT id, project_id, title, created_at, updated_at, ended, mandate, channels, follows, inputs, assignments, delivery, latest_report
         FROM tickets WHERE project_id = $1 AND ended IS NULL AND assignments @> $2::jsonb FOR UPDATE`, [projectId, JSON.stringify([{id:assignmentId}])])
      for (const r of rows.rows) {
        const t = this.parseTicket(r)
        const a = t.assignments.find(x => x.id === assignmentId)
        if (a != null) {
          const res = fn(t, a)
          if (res != null) return { ok: false as const, error: res.error }
          await this.saveTicket(tx, t)
          await this.bump(tx, projectId)
          return { ok: true as const }
        }
      }
      return { ok: false as const, error: '找不到这张派工' }
    })
    if (out.ok) await this.events.afterWrite(projectId)
    return out
  }

  private async ensureThread(projectId: string, key: string, ref: { source: string; id: string }, label?: string): Promise<void> {
    await this.db.tx(async tx => { await this.ensureThreadTx(tx, projectId, key, ref, label) })
  }

  private async ensureThreadTx(tx: Tx, projectId: string, key: string,
    ref: { source: string; id: string }, label?: string): Promise<void> {
    await tx.query(
      `INSERT INTO threads (project_id, key, ref_source, ref_id, label, state) VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (project_id, key) DO NOTHING`,
      [projectId, key, ref.source, ref.id, label ?? key, JSON.stringify({ subscriptions: [], queued: [], evaluating: null, expired: 0 } satisfies ThreadState)])
  }

  async recordEvent(projectId: string, kind: string, payload: Record<string, unknown>): Promise<void> {
    await this.db.query('INSERT INTO events (project_id, kind, payload) VALUES ($1,$2,$3)', [projectId, kind, JSON.stringify(payload)])
  }

  /** 面板用的工单列表。 */
  async listTickets(projectId: string): Promise<TicketRow[]> {
    const rows = await this.db.query(
      `SELECT id, project_id, title, created_at, updated_at, ended, mandate, channels, follows, inputs, assignments, delivery, latest_report
       FROM tickets WHERE project_id = $1 AND (ended IS NULL OR
         id IN (SELECT id FROM tickets WHERE project_id=$1 AND ended IS NOT NULL ORDER BY updated_at DESC LIMIT 200))
         ORDER BY created_at DESC`, [projectId])
    return rows.map(r => this.parseTicket(r))
  }

  async getTicket(projectId: string, id: string): Promise<TicketRow | null> {
    return this.db.tx(async tx => this.loadTicket(tx, projectId, id))
  }

  stageOf(t: TicketRow) { return ticketStage(t) }
}
