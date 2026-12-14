import { gate, requirements } from './requirements.js'
import { scheduleList } from './schedules.js'
/**
 * 状态序列化：把 Neon 中的领域状态渲染成 Nexus 工作台的两个契约
 * （workbench.ts 的 StateBody 与 wb-superagent.ts 的 SaState）。
 * 各实例按 projects.version 判断 304，防止切换实例后状态过期。
 */
import type { Db } from '../db.js'
import type { Engine } from './engine.js'
import { hashId, isoOf } from '../util.js'

export class StateView {
  constructor(
    private db: Db,
    private engine: Engine,
  ) {}

  async dbVersion(projectId: string): Promise<number> {
    const rows = await this.db.query(`SELECT version FROM projects WHERE id = $1`, [projectId])
    return rows.length > 0 ? Number((rows[0] as Record<string, unknown>).version) : 0
  }

  /** GET /__dsh_a2a/state 响应体。 */
  async stateBody(projectId: string, userId: string): Promise<Record<string, unknown>> {
    const [groups, members, agents, events, dispatches] = await Promise.all([
      this.db.query(`SELECT value FROM kv WHERE key='groups' AND project_id=$1`, [projectId]),
      this.db.query(`SELECT id, kind, user_id, agent_id, role, display_name, suspended FROM members WHERE project_id = $1 AND NOT suspended ORDER BY created_at`, [projectId]),
      this.db.query(`SELECT id, name, role, status, last_seen_at, session_ended_at FROM agents WHERE project_id = $1`, [projectId]),
      this.db.query(`SELECT id, kind, payload, at FROM events WHERE project_id = $1 ORDER BY id DESC LIMIT 40`, [projectId]),
      this.db.query(`SELECT am.id, am.kind, am.created_at, am.read_at, a.name AS agent FROM agent_messages am JOIN agents a ON a.id = am.agent_id WHERE am.project_id = $1 AND am.kind<>'dm' ORDER BY am.id DESC LIMIT 30`, [projectId]),
    ])
    const agentRows = agents as Array<Record<string, unknown>>
    const memberRows = members as Array<Record<string, unknown>>
    const live = (name: string): boolean => {
      const ag = agentRows.find(a => String(a.name) === name)
      if (ag == null) return false
      if (
        String(ag.status) !== 'active' ||
        (ag.session_ended_at != null && (!ag.last_seen_at || isoOf(ag.session_ended_at) >= isoOf(ag.last_seen_at)))
      )
        return false
      const seen = ag.last_seen_at == null ? Infinity : Date.now() - new Date(isoOf(ag.last_seen_at)).getTime()
      return seen < 10 * 60_000
    }
    const teamName = 'main'
    const sessionRows = memberRows.map(m => ({
      id: m.kind === 'agent' ? `agent:${String(m.agent_id)}` : `user:${String(m.user_id)}`,
      label: String(m.display_name),
      name: String(m.display_name),
      team: teamName,
      description: m.kind === 'agent' ? `AI 成员（${String(m.role)}）` : '人类成员',
      joined: true,
      live: m.kind === 'agent' ? live(String(m.display_name)) : String(m.user_id) === userId,
    }))
    const canvasMembers = memberRows.map(m => ({
      id: m.kind === 'agent' ? `agent:${String(m.agent_id)}` : `user:${String(m.user_id)}`,
      team: teamName,
      joined: true,
      live: m.kind === 'agent' ? live(String(m.display_name)) : String(m.user_id) === userId,
      remote: m.kind === 'agent',
    }))
    const activity = (events as Array<Record<string, unknown>>).slice().reverse().map(e => {
      const p = (e.payload ?? {}) as Record<string, unknown>
      return {
        ts: new Date(isoOf(e.at)).getTime(),
        dir: String(e.kind).startsWith('trigger.') ? 'in' : 'out',
        team: teamName,
        peer: String(p.actor ?? p.member ?? p.ticketId ?? 'platform'),
        ok: true,
      }
    })
    const tasks = (dispatches as Array<Record<string, unknown>>).map(d => ({
      taskId: `dm-${String(d.id)}`,
      team: String(d.agent),
      startedAt: new Date(isoOf(d.created_at)).getTime(),
      status: d.read_at == null ? 'pending' : 'done',
      brief: `${String(d.kind)} → ${String(d.agent)}`,
      direction: 'outbound',
      settleable: false,
    }))
    const remote = agentRows.map(a => ({
      memberRef: `agent:${String(a.id)}`,
      team: teamName,
      name: String(a.name),
      origin: 'codex-cloud',
      via: String(a.status) === 'active' ? '凭证有效' : '凭证已吊销',
    }))
    return {
      zone: 'superteam',
      version: '1.0.0',
      sessions: sessionRows,
      canvas: {
        teams: [{
          name: teamName,
          team: teamName,
          members: canvasMembers,
          superagentTeam: true,
        }, ...((groups[0]?.value ?? []) as Array<{name:string;ids:string[]}>).map(g=>({
          name:g.name, team:g.name, members:g.ids.map(i=>canvasMembers.find(m=>m.id===i)).filter(Boolean),
        }))],
        revision: 1,
      },
      peers: [],
      remote,
      activity,
      tasks,
      tasksDead: [],
      archived: [],
      scopeHints: { hint: '成员可拖入团队画布编排；AI 成员通过「接入我的 AI」加入。' },
      registry: { teams: [{ team: teamName, members: memberRows.map(m => String(m.display_name)), live: sessionRows.filter(s => s.live).length }] },
    }
  }

  /** GET /__dsh_a2a/superagent 响应体（SaState）。 */
  async saState(projectId: string, overview = false): Promise<Record<string, unknown>> {
    // The landing page displays pending requests only. In particular it
    // never needs to fetch 60 historical discussions, reports or schedules.
    const visible = `state->'evaluating'->>'id' IS NOT NULL OR state->'queued'->0 IS NOT NULL` +
      (overview ? '' : ` OR key='web:general' OR key IN (
        SELECT key FROM threads WHERE project_id=$1 ORDER BY last_at DESC NULLS LAST LIMIT 60)`)
    const [projRows, tickets, threads, decisions, triggers, members, agents, hooks, profile, schedules] = await Promise.all([
      this.db.query(`SELECT ${overview ? "settings - ARRAY['goal','routerPrompt','workerPrompt','observerPrompt','delivery']" : "settings"} AS settings
        FROM projects WHERE id = $1`, [projectId]),
      this.engine.listTickets(projectId),
      this.db.query(
        `SELECT project_id, key, ref_source, ref_id, label, created_at, last_at, state,meta FROM threads WHERE project_id = $1 AND (
        ${visible}
      ) ORDER BY last_at DESC NULLS LAST`,
        [projectId],
      ),
      overview ? [] : this.db.query(
        `SELECT id, thread_key, kind, at, trigger_ids, ticket_id, reason, decided_by FROM decisions WHERE project_id = $1 ORDER BY at DESC LIMIT 60`,
        [projectId],
      ),
      this.db.query(
        `SELECT recent.* FROM threads h CROSS JOIN LATERAL (
        SELECT id, source, actor_id, person, at, thread_key, text FROM triggers
        WHERE project_id=h.project_id AND thread_key=h.key ORDER BY at DESC LIMIT CASE WHEN h.key='web:general' THEN 50 ELSE 12 END
      ) recent WHERE h.project_id=$1 AND (
        ${visible}
      ) ORDER BY recent.at DESC`,
        [projectId],
      ),
      overview ? [] : this.db.query(
        `SELECT id, kind, role, display_name FROM members WHERE project_id = $1 AND suspended = false`,
        [projectId],
      ),
      this.db.query(
        `SELECT a.id, a.name, a.role,${overview ? "a.profile-'prompt'" : "a.profile"} AS profile, a.status, a.last_seen_at, a.session_started_at,a.session_ended_at FROM agents a JOIN members m ON m.agent_id = a.id WHERE m.project_id = $1 AND NOT m.suspended ORDER BY a.created_at`,
        [projectId],
      ),
      this.db.query('SELECT repo,events_received,last_event_at FROM github_hooks WHERE project_id=$1', [
        projectId,
      ]),
      this.db.query('SELECT mode FROM review_profiles WHERE project_id=$1', [projectId]),
      overview ? [] : this.db.query(scheduleList,[projectId]),
    ])
    const settings = ((projRows[0] as Record<string, unknown> | undefined)?.settings ?? {}) as Record<string, unknown>
    const memberRows = members as Array<Record<string, unknown>>
    const agentRows = agents as Array<Record<string, unknown>>
    const routerName = String(settings.router ?? (agentRows.find(a => String(a.role) === 'router') ?? { name: memberRows.find(m => String(m.role) === 'router')?.display_name ?? '' }).name ?? '')
    const triggerList = triggers as Array<Record<string, unknown>>
    const decisionList = decisions as Array<Record<string, unknown>>
    const threadRows = threads as Array<Record<string, unknown>>

    const saThreads = threadRows.map(th => {
      const state = (th.state ?? {}) as { subscriptions?: string[]; evaluating?: { id: string; deadline: string } | null; queued?: string[] }
      const thKey = String(th.key)
      const thTriggers = triggerList
        .filter(t => String(t.thread_key) === thKey)
        .reverse()
        .map(t => ({
          id: String(t.id),
          actor: { source: String(t.source), id: String(t.actor_id) },
          at: isoOf(t.at),
          text: String(t.text),
          disposition: { person: t.person === true },
        }))
      const thDecisions = decisionList
        .filter(d => String(d.thread_key) === thKey)
        .slice(0, 8)
        .map(d => ({
          id: String(d.id), kind: String(d.kind), at: isoOf(d.at),
          ticketId: d.ticket_id == null ? undefined : String(d.ticket_id),
          triggerIds: (d.trigger_ids ?? []) as string[],
          reason: d.reason ?? undefined,
        }))
      return {
        key: thKey,router:(th.meta as any)?.router??routerName,withdrawn:(th.meta as any)?.withdrawn,
        ref: { source: String(th.ref_source), id: String(th.ref_id) },
        createdAt: isoOf(th.created_at),
        lastAt: th.last_at == null ? null : isoOf(th.last_at),
        evaluating: state.evaluating == null ? null : { id: state.evaluating.id, deadline: state.evaluating.deadline },
        queued: Array.isArray(state.queued) ? state.queued : [],
        triggers: thTriggers,
        decisions: thDecisions,
        replies: [],
      }
    })

    const rules = requirements(settings)
    const saTickets = tickets.map((t) => {
      const check = gate(t, rules)
      const stage = this.engine.stageOf(t, check)
      const last = t.assignments.length > 0 ? t.assignments[t.assignments.length - 1] : undefined
      return {
        id: t.id,
        title: t.title,
        createdAt: t.created_at,
        updatedAt: t.updated_at,
        kind: t.mandate.kind,
        step: t.mandate.step,
        target: t.mandate.target,
        question: t.mandate.question,
        strict: t.mandate.strict,
        router: t.mandate.router,
        parentId: t.mandate.parentId,
        creator: t.mandate.creator,
        progress: t.mandate.progress,
        judge: t.mandate.judge,
        mandate: {
          strength: t.mandate.strength,
          scope: t.mandate.scope,
          // Historical imports can lack basis. Don't discard the entire project
          // (or invent an origin) because one ticket has no provenance.
          basis: { via: t.mandate.basis?.via },
          actor: t.mandate.actor,
        },
        channels: overview ? undefined : t.channels,
        latestReport: overview && t.latest_report ? { state: t.latest_report.state, summary: t.latest_report.summary } : t.latest_report,
        check: overview ? { state: check.state } : check,
        ended: t.ended ?? undefined,
        attention: !t.mandate.kind && last?.question != null ? { question: last.question } : undefined,
        follows: overview ? undefined : t.follows.map((f) => ({ thread: f.thread, closed: f.closed })),
        delivery: t.delivery ?? undefined,
        assignments: overview ? (last ? [{ member: last.member, interrupted: last.interrupted }] : []) : t.assignments.map((a) => ({
          id: a.id,
          startedAt: a.startedAt,
          endedAt: a.endedAt,
          state: a.state,
          member: a.member,
          interrupted: a.interrupted,
          report:
            a.report == null ? undefined : { state: a.report.state, summary: a.report.summary, at: a.report.at },
        })),
        inputs: overview ? [] : t.inputs.map((i) => ({ id: i.id, text: i.text, person: i.person, read: i.readAt != null })),
        stage,
      }
    })

    return {
      github: hooks[0] ?? null,
      schedules,
      reviewMode: profile[0]?.mode,
      overview,
      requirements: overview ? undefined : rules,
      people: memberRows.filter((m) => m.kind === 'human').map((m) => String(m.display_name)),
      agents: agentRows.map((a) => ({
        id: a.id,
        name: a.name,
        role: a.role,
        profile: a.profile,
        status: a.status,
        lastSeenAt: a.last_seen_at,
        sessionStartedAt: a.session_started_at,
        sessionEndedAt: a.session_ended_at,
      })),
      settings: {
        router: routerName,
        goal: settings.goal,
        routerPrompt: settings.routerPrompt,
        workerPrompt: settings.workerPrompt,
        observerPrompt: settings.observerPrompt,
        delivery: settings.delivery,
        members: memberRows.filter((m) => String(m.role) !== 'human').map((m) => String(m.display_name)),
        acceptMode: String(settings.acceptMode ?? 'manual'),
        paused: settings.paused === true,
        sources: { workbench: true, a2a: true },
        remoteMembers: agentRows.map((a) => ({
          ref: `agent:${String(a.id)}`,
          key: String(a.status) === 'active' ? 'pinned' : 'revoked',
          url: '/api/v1',
        })),
        allowed: { github: [] },
      },
      policyVersion: 'v1-' + hashId('policy', projectId).slice(0, 8),
      teams: [{ id: '' }],
      threads: saThreads,
      tickets: saTickets,
      health: [],
      a2a: { enabled: true, address: null, health: {} },
      executor: {
        bindings: tickets.flatMap((t) => {
          const a = [...t.assignments].reverse().find(x => x.state !== 'ended')
          return a != null ? [{ member: a.member, ticketId: t.id, at: a.startedAt ?? t.updated_at }] : []
        }),
      },
    }
  }
}
