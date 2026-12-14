/** 领域类型：依据 dsh-superagent-prototype/docs/001-domain.md 适配。 */

export type SourceKind = 'web' | 'github' | 'agent'
export type ActorKind = 'human' | 'agent' | 'github'
export type DecisionKind = 'accept' | 'stop' | 'ignore' | 'unavailable'
export type ReportState = 'progress' | 'waiting' | 'ready' | 'blocked' | 'failed' | 'dropped'
export type AssignmentState = 'pending' | 'running' | 'ended'
export type EffectKind = 'launch' | 'delivery' | 'relay' | 'notice' | 'reply'
export type OutboxKind = 'acknowledgement' | 'answer' | 'result' | 'attention'
export type MemberRole = 'human' | 'router' | 'worker' | 'observer'

export interface TriggerRow {
  id: string
  project_id: string
  source: string
  ext_id: string
  actor_id: string
  actor_kind: string
  person: boolean
  at: string
  thread_key: string
  text: string
  meta: Record<string, unknown>
}

export interface ThreadState {
  subscriptions: string[]        // 订阅该线程的工单 id
  queued: string[]              // 等待评估的触发 id
  evaluating: { id: string; deadline: string; triggerIds: string[]; primary: string; deliveredAt?: string } | null
  expired: number
}

export interface ThreadRow {
  project_id: string
  key: string
  ref_source: string
  ref_id: string
  label: string
  created_at: string
  last_at: string | null
  state: ThreadState
  meta: Record<string, unknown>
}

export type WorkKind = 'goal' | 'milestone'
export interface Evidence {
  method: string
  test?: string
  next: string
  evidence?: string
  untested?: string
  before?: number
  after?: number
  unit?: string
  direction?: 'lower' | 'higher'
  run?: string
  revision?: string
}

export interface Mandate {
  requirementCheck?: import('./requirements.js').CheckRecord
  kind?: WorkKind
  step?: number
  target?: number
  question?: number
  trashed?: { by: string; at: string; batch: string }
  strict?: boolean
  router?: string
  parentId?: string
  creator?: string
  progress?: number
  judge?: boolean
  strength: 'explicit' | 'inferred'
  scope: string
  basis: { via: 'addressed' | 'followup' | 'admission' | 'bot' }
  actor: { source: string; id: string }
  policyVersion: string
}

export interface AssignmentRecord {
  id: string
  member: string                 // 成员显示名（worker agent）
  agentId: string | null
  state: AssignmentState
  startedAt?: string
  endedAt?: string
  report?: { state: ReportState; summary: string; at: string }
  question?: string             // 待人工决定的问题
  launches: number
  interrupted?: boolean
  recoveryNote?: string
}

export interface InputRecord {
  id: string
  triggerId?: string
  text: string
  person: boolean
  deliveredAt?: string
  readAt?: string
}

export interface TicketRow {
  id: string
  project_id: string
  title: string
  created_at: string
  updated_at: string
  ended: { at: string; outcome: string; reason?: string; by?: string } | null
  mandate: Mandate
  channels: Array<{ source: string; thread: string }>
  follows: Array<{ thread: string; own?: boolean; closed?: { at: string; outcome: string } }>
  inputs: InputRecord[]
  assignments: AssignmentRecord[]
  delivery: { error: string; at: string } | null
  latest_report: {
    requirementsVersion?: number
    state: ReportState
    summary: string
    at: string
    question?: string
    evidence?: Evidence
    author?: string
  } | null
}

export interface DecisionRow {
  id: string
  project_id: string
  thread_key: string
  kind: DecisionKind
  at: string
  trigger_ids: string[]
  ticket_id: string | null
  reason: Array<{ code: string; text?: string }> | null
  decided_by: string
}

export interface EffectRow {
  id: number
  project_id: string
  kind: EffectKind
  key: string
  payload: Record<string, unknown>
  attempts: number
  last_error: string | null
  due_at: string
  state: 'waiting' | 'done'
}

export interface OutboxRow {
  id: string
  project_id: string
  ticket_id: string | null
  kind: OutboxKind
  channel: { source: string; thread: string }
  text: string
  status: 'pending' | 'sent' | 'dropped'
  created_at: string
  sent_at: string | null
  error: string | null
}

/** 工单面板阶段（上游 003-execution 的 stage 表简化映射）。 */
export type TicketStage =
  | { stage: 'person'; action: 'answer' | 'review' | 'blocked' | 'failed' | 'delivery' }
  | { stage: 'working'; action: 'queued' | 'ongoing' }
  | { stage: 'idle' }
  | null

export function ticketStage(t: TicketRow): TicketStage {
  if (t.ended !== null) return null
  if (t.mandate.kind)
    return t.latest_report?.state === 'ready'
      ? { stage: 'person', action: 'review' }
      : { stage: 'working', action: 'ongoing' }
  if (t.delivery !== null) return { stage: 'person', action: 'delivery' }
  const running = [...t.assignments].reverse().find(a => a.state !== 'ended')
  const latest = t.assignments.length > 0 ? t.assignments[t.assignments.length - 1] : undefined
  if ((latest?.question ?? t.latest_report?.state) !== undefined) {
    const st = t.latest_report?.state
    if (st === 'blocked') return { stage: 'person', action: 'blocked' }
    if (st === 'failed') return { stage: 'person', action: 'failed' }
    if (latest?.question != null && (st === 'waiting' || st === undefined)) return { stage: 'person', action: 'answer' }
  }
  if (t.latest_report?.state === 'ready') return { stage: 'person', action: 'review' }
  if (running === undefined) return { stage: 'idle' }
  return running.state === 'pending' ? { stage: 'working', action: 'queued' } : { stage: 'working', action: 'ongoing' }
}

/** waitsForPerson：最近报告 blocked/failed 且其后无人消息（上游谓词）。 */
export function waitsForPerson(t: TicketRow): boolean {
  const st = t.latest_report?.state
  return st === 'blocked' || st === 'failed'
}
