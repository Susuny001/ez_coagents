import { gate, type Requirements } from './requirements.js'
import type { TicketRow } from './types.js'
import { isoOf } from '../util.js'

export type RosterEntry = {
  kind: string
  role: string
  display_name: string
  profile?: { manager?: string; title?: string; prompt?: string }
  last_seen_at?: unknown
  session_ended_at?: unknown
}

// Read from canonical tickets, not from the ephemeral unread queue. A heartbeat
// is evidence of a connection only. Project-wide load avoids double booking.
export function routerDuty(router: string, tickets: TicketRow[], roster: RosterEntry[], rules?: Requirements) {
  const work = tickets.filter((t) => !t.ended && !t.mandate.kind)
  const stateOf = (t: TicketRow) => {
    const a = t.assignments.at(-1)
    const state = t.latest_report?.state
    if (state === 'ready') return rules && gate(t, rules).state === 'stale' ? 'help' : 'review'
    if (
      !a ||
      a.state === 'ended' ||
      a.interrupted ||
      t.delivery ||
      a.question ||
      state === 'blocked' ||
      state === 'failed' ||
      state === 'waiting'
    )
      return 'help'
    return a.state === 'pending' ? 'pending' : 'running'
  }
  const mine = work
    .filter((t) => t.mandate.router === router)
    .sort((a, b) => (a.latest_report?.at ?? a.updated_at).localeCompare(b.latest_report?.at ?? b.updated_at))
  const reviewQueue = mine
    .filter((t) => stateOf(t) === 'review')
    .map((t) => ({
      ticketId: t.id,
      member: t.assignments.at(-1)?.member,
      reportAt: t.latest_report!.at,
    }))
  const needsHelp = mine
    .filter((t) => stateOf(t) === 'help')
    .map((t) => ({
      ticketId: t.id,
      member: t.assignments.at(-1)?.member,
      reportAt: t.latest_report?.at,
      reason:
        (rules && gate(t, rules).state === 'stale' && '要求或范围变化，请执行者重新核对并提交') ||
        t.assignments.at(-1)?.recoveryNote ||
        t.delivery?.error ||
        t.latest_report?.question ||
        t.latest_report?.state ||
        '核实派工',
    }))
  const workers = roster
    .filter((m) => m.kind === 'agent' && m.role === 'worker')
    .map((m) => {
      const load: Record<ReturnType<typeof stateOf>, string[]> = { pending: [], running: [], review: [], help: [] }
      const otherWork: string[] = []
      let lastReportAt: string | undefined
      for (const t of work) {
        const a = t.assignments.at(-1)
        if (!a || a.state === 'ended' || a.member !== m.display_name) continue
        if (t.mandate.router === router) load[stateOf(t)].push(t.id)
        else otherWork.push(t.id)
        if (a.report?.at && (!lastReportAt || a.report.at > lastReportAt)) lastReportAt = a.report.at
      }
      const seen = m.last_seen_at && isoOf(m.last_seen_at)
      const ended = m.session_ended_at && isoOf(m.session_ended_at)
      return {
        name: m.display_name,
        manager: m.profile?.manager,
        lastSeenAt: seen || null,
        lastReportAt,
        connection:
          ended && (!seen || Date.parse(String(ended)) >= Date.parse(String(seen)))
            ? 'ended'
            : !seen
              ? 'unknown'
              : Date.now() - Date.parse(String(seen)) < 600000
                ? 'recent'
                : 'stale',
        ...load,
        otherWork,
        noOpenWork: !otherWork.length && Object.values(load).every((ids) => !ids.length),
      }
    })
  return { reviewQueue, needsHelp, workers }
}
