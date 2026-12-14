import type { Db, Tx } from '../db.js'
import { hashId, nowIso } from '../util.js'
import type { TicketRow } from './types.js'
import { lockTree, type Operator } from './work.js'

type Requirement = {
  id: string
  text: string
  by: string
  at: string
  source: 'human' | 'router'
  note?: { text: string; by: string; at: string }
}
export type Requirements = { version: number; items: Requirement[] }
export type CheckInput = {
  ticketId: string
  id: string
  version: number
  decision: 'pass' | 'fix' | 'conflict'
  note: string
}
export type CheckRecord = {
  version: number
  context: string
  results: Record<
    string,
    { decision: CheckInput['decision']; note: string; by: string; at: string; requirement: string }
  >
}
export type RuleChange = {
  action: 'add' | 'edit' | 'delete' | 'annotate'
  id?: string
  text?: string
  version: number
}

export function requirements(settings: Record<string, unknown>): Requirements {
  return (settings.requirements as Requirements) ?? { version: 0, items: [] }
}

// All topology, requirement and gate mutations use the same project transaction lock.
export async function readRequirements(tx: Tx, pid: string) {
  const [p] = (
    await tx.query<{ settings: Record<string, unknown> }>('SELECT settings FROM projects WHERE id=$1', [pid])
  ).rows
  return requirements(p.settings)
}

export async function changeRequirement(db: Db, pid: string, who: Operator, b: RuleChange) {
  const reject = (error: string) => ({ ok: false as const, error })
  if (!['router', 'human'].includes(who.role)) return reject('仅项目人类成员和总工可编辑要求')
  if (!['add', 'edit', 'delete', 'annotate'].includes(b.action)) return reject('请选择添加、修改、补注或删除')
  const text = typeof b.text === 'string' ? b.text.trim() : ''
  if (b.action !== 'delete' && (!text || text.length > 2000)) return reject('请输入 1 至 2000 字的具体要求')
  return db.tx(async (tx) => {
    await lockTree(tx, pid)
    const previous = await readRequirements(tx, pid)
    if (previous.version !== b.version) return reject('要求已变更，请先读取最新版本再修改')
    const version = previous.version + 1
    const old = previous.items.find((r) => r.id === b.id)
    const action = b.action
    if (action !== 'add' && !old) return reject('找不到这条要求')
    if (action !== 'add' && old?.source === 'human' && who.role === 'router' && action !== 'annotate')
      return reject('总工不能覆盖或删除人类原文，可用 annotate 添加总工补注')
    if (action === 'annotate' && (who.role !== 'router' || old?.source !== 'human'))
      return reject('补注仅供总工说明人类要求的执行方式')
    if (action === 'add' && previous.items.length >= 60) return reject('最多同时启用 60 条要求，请合并相近条目')
    const at = nowIso()
    const entry: Requirement =
      action === 'annotate'
        ? { ...old!, note: { text, by: who.name, at } }
        : {
            id: action === 'add' ? 'R-' + version : old!.id,
            source: who.role === 'human' ? 'human' : 'router',
            by: who.name,
            at,
            text,
          }
    const items =
      action === 'add'
        ? [...previous.items, entry]
        : action === 'delete'
          ? previous.items.filter((x) => x.id !== b.id)
          : previous.items.map((x) => (x.id === b.id ? entry : x))
    const next = { version, items }
    const summary =
      who.name +
      ' ' +
      { add: '新增', edit: '修改', delete: '移除', annotate: '补注' }[action] +
      ' ' +
      entry.id +
      ' · ' +
      (action === 'delete' ? old!.text : text)
    await tx.query(
      `UPDATE projects SET settings=jsonb_set(settings,'{requirements}',$2::jsonb),version=version+1 WHERE id=$1`,
      [pid, JSON.stringify(next)],
    )
    await tx.query(`INSERT INTO events(project_id,kind,payload) VALUES($1,'requirements.changed',$2)`, [
      pid,
      JSON.stringify({
        actor: who.name,
        version,
        action,
        summary,
        old,
        entry: action === 'delete' ? undefined : entry,
      }),
    ])
    await tx.query(
      `INSERT INTO agent_messages(project_id,agent_id,kind,payload)
      SELECT a.project_id,a.id,'notice',$2 FROM agents a JOIN members m ON m.agent_id=a.id AND m.project_id=a.project_id
      WHERE a.project_id=$1 AND a.status='active' AND NOT m.suspended`,
      [
        pid,
        JSON.stringify({
          kind: 'requirements',
          version,
          title: '项目补充要求已变更',
          text: summary + '。用 requirements 读最新版本，重新核对未结束的工单。',
        }),
      ],
    )
    return { ok: true as const, requirements: next }
  })
}

function context(t: TicketRow) {
  return hashId(
    t.id,
    t.title,
    t.mandate.scope,
    t.mandate.router ?? '',
    t.mandate.parentId ?? '',
    t.mandate.kind ?? 'work',
    t.assignments.at(-1)?.id ?? '',
    ...t.inputs.map((x) => x.id),
  )
}

// Editing your own goal or amending an unrelated rule must not resolve an escalation.
// Keep the decision in the audit log, release the block only on an upstream reply/edit.
export function resolveConflict(t: TicketRow) {
  const check = t.mandate.requirementCheck
  if (!check) return
  for (const [id, v] of Object.entries(check.results)) if (v.decision === 'conflict') delete check.results[id]
}

export function invalidatePasses(t: TicketRow) {
  const check = t.mandate.requirementCheck
  if (!check) return
  for (const [id, v] of Object.entries(check.results)) if (v.decision === 'pass') delete check.results[id]
}

export function gate(t: TicketRow, rules: Requirements) {
  const record = t.mandate.requirementCheck
  const current = record?.version === rules.version && record.context === context(t)
  if (t.ended)
    return {
      state: record ? 'archived' : 'none',
      version: record?.version ?? 0,
      pending: [],
      results: record?.results ?? {},
    }
  const results: CheckRecord['results'] = current ? record.results : {}
  if (!current && record) {
    for (const r of rules.items) {
      const v = record.results[r.id]
      if (v?.decision === 'conflict' && v.requirement === r.text) results[r.id] = v
    }
  }
  const pending = rules.items.filter((r) => results[r.id]?.decision !== 'pass').map((r) => r.id)
  const state = !rules.items.length
    ? 'none'
    : pending.some((id) => results[id]?.decision === 'conflict')
      ? 'conflict'
      : pending.some((id) => results[id]?.decision === 'fix')
        ? 'fix'
        : !pending.length
          ? 'passed'
          : !current && (record || t.latest_report?.state === 'ready')
            ? 'stale'
            : 'pending'
  return { state, version: rules.version, pending, results }
}

export function gateError(t: TicketRow, rules: Requirements, approve = false) {
  if (!rules.items.length) return
  const g = gate(t, rules)
  if (g.state === 'conflict') return '原单与项目要求冲突，请先由上级答复或修订工单'
  if (g.state === 'fix') return '发现实现违背要求，请修正后重新自查'
  if (g.state !== 'passed')
    return `请先核对是否遵守用户要求 v${g.version}。运行 requirements，再逐项执行 requirement-check ${t.id} ${g.pending[0]} pass --version ${g.version} -- 核对依据`
  if (!approve && t.latest_report?.state === 'ready') return '已有待验收报告，修改交付前请重新逐项核对'
  if (approve && t.latest_report?.requirementsVersion !== rules.version)
    return '要求已变更，请原提交人核对后重新提交'
}

export function applyCheck(t: TicketRow, who: Operator, rules: Requirements, b: CheckInput) {
  const a = t.mandate.kind ? undefined : t.assignments.at(-1)
  if (t.ended || t.mandate.trashed) return '工单已结束'
  if (
    t.mandate.kind
      ? who.role !== 'router' || t.mandate.router !== who.name
      : who.role !== 'worker' || a?.agentId !== who.id || a?.state !== 'running' || a.interrupted
  )
    return '只有当前已认领的执行者或持有该目标的总工可以自查'
  if (rules.version !== b.version) return '要求已变更，运行 requirements 后重查'
  const rule = rules.items.find((r) => r.id === b.id)
  if (!rule) return '该要求不在当前项目中'
  if (
    !['pass', 'fix', 'conflict'].includes(b.decision) ||
    typeof b.note !== 'string' ||
    !b.note.trim() ||
    b.note.length > 2000
  )
    return '请选择 pass、fix 或 conflict，填写核对依据或冲突原因（最多 2000 字）'
  if (/^(通过|是|已?符合(要求)?|已?遵守|已?核对|无误|没问题|ok|pass)[。！.!]*$/i.test(b.note.trim()))
    return '请具体说明核对了什么，附上可复查的依据或冲突原因'
  if (t.latest_report?.state === 'ready') invalidatePasses(t)
  const { results } = gate(t, rules)
  if (results[b.id]?.decision === 'conflict' && b.decision !== 'conflict') return '该冲突待上级答复，不能自行解除'
  const at = nowIso()
  results[b.id] = { decision: b.decision, note: b.note.trim(), by: who.name, at, requirement: rule.text }
  t.mandate.requirementCheck = { version: rules.version, context: context(t), results }
  // A new statement cannot retroactively certify an earlier submission.
  if (t.latest_report?.state === 'ready') {
    t.latest_report = null
    if (a) delete a.report
  }
  if (b.decision === 'conflict') {
    const question = `原工单与 ${b.id} 冲突，请修订工单或澄清要求。${b.note.trim()}`
    t.latest_report = { state: 'blocked', summary: question, question, at, author: who.name }
    if (a) {
      a.question = question
      a.report = { state: 'blocked', summary: question, at }
    }
  }
  t.updated_at = at
  return null
}
