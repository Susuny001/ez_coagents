/**
 * Effects：持久化副作用队列（上游 src/app/effects.ts 的适配）。
 * kind/key 唯一；入队在命令事务内，执行在提交后；失败指数退避。
 * 处理时机：每次写入后的 afterWrite + 周期性 pass（Serverless 环境重启后由 pass 恢复执行）。
 */
import type { Db, Tx } from '../db.js'
import type { Engine } from './engine.js'
import { nowIso } from '../util.js'

export class Effects {
  private chain: Promise<number> = Promise.resolve(0)

  constructor(
    private db: Db,
    private engine: Engine,
  ) {}

  private inboxFlush?: { at: number; promise: Promise<number> }
  // A burst of agents checking mail shares one sweep. Writes still schedule their own sweep immediately.
  flushInbox() {
    if (!this.inboxFlush || Date.now() - this.inboxFlush.at >= 2000) {
      this.inboxFlush = { at: Date.now(), promise: this.processDue() }
    }
    return this.inboxFlush.promise
  }

  /** 处理到期副作用；串行化：并发调用依序各跑一轮，返回各自处理的行数。 */
  async processDue(limit = 50): Promise<number> {
    this.inboxFlush = undefined
    const run = this.chain.catch(() => 0).then(() => this.runOnce(limit))
    this.chain = run.catch(() => 0)
    return run
  }

  private async runOnce(limit: number): Promise<number> {
    const due = await this.db.query<{ id: number; project_id: string; kind: string; key: string; payload: Record<string, unknown>; attempts: number }>(
      `SELECT id, project_id, kind, key, payload, attempts FROM effects
       WHERE state = 'waiting' AND due_at <= now() ORDER BY id LIMIT $1`, [limit])
    let done = 0
    for (const row of due) {
      try {
        await this.db.tx(async tx => {
          const claimed = await tx.query(`SELECT id FROM effects WHERE id=$1 AND state='waiting' AND due_at <= now() FOR UPDATE SKIP LOCKED`, [row.id])
          if (!claimed.rowCount) return
          const ok = await this.run(tx, row)
          if (ok) {
            await tx.query(`UPDATE effects SET state = 'done' WHERE id = $1`, [row.id])
            done++
          }
        })
      } catch (err) {
        const attempts = row.attempts + 1
        const backoff = Math.min(60_000 * 2 ** Math.min(attempts, 6), 3_600_000)
        await this.db.query(
          `UPDATE effects SET attempts = $1, last_error = $2, due_at = now() + ($3 || ' milliseconds')::interval WHERE id = $4`,
          [attempts, String((err as Error).message).slice(0, 300), String(backoff), row.id])
        console.error(`[effects] ${row.kind}/${row.key} 失败（第 ${attempts} 次）：${(err as Error).message}`)
      }
    }
    return done
  }

  private async run(
    tx: Tx,
    row: { id: number; project_id: string; kind: string; payload: Record<string, unknown> },
  ): Promise<boolean> {
    const pid = row.project_id
    const p = row.payload
    const send = async (agentId: string, kind: string, payload: unknown) => {
      await tx.query('INSERT INTO agent_messages (project_id, agent_id, kind, payload) VALUES ($1,$2,$3,$4)',
        [pid, agentId, kind, JSON.stringify(payload)])
    }
    switch (row.kind) {
      case 'launch':
      case 'delivery': {
        const ticketId = String(p.ticketId)
        const record = (await tx.query('SELECT * FROM tickets WHERE project_id=$1 AND id=$2 AND ended IS NULL FOR UPDATE', [pid, ticketId])).rows[0]
        if (!record) return true
        const t = this.engine.parseTicket(record)
        const a = t.assignments.at(-1)
        if (!a?.agentId || a.state === 'ended') return true
        if (row.kind === 'delivery') {
          const input = t.inputs.find(i => i.id === p.inputId)
          if (input && !input.readAt) await send(a.agentId, 'input', {ticketId, inputId:input.id, text:input.text, person:input.person})
        } else if (a.id === p.assignmentId && a.state === 'pending') {
          await tx.query(`UPDATE agent_messages SET read_at=now() WHERE agent_id=$1 AND kind='assignment'
            AND payload->>'assignmentId'=$2 AND read_at IS NULL`, [a.agentId, a.id])
          await send(a.agentId, 'assignment', {
            ticketId,
            router: t.mandate.router,
            parentId: t.mandate.parentId,
            strict: t.mandate.strict,
            assignmentId: a.id,
            title: t.title,
            member: a.member,
            scope: t.mandate.scope,
            channels: t.channels,
            originText: t.inputs[0]?.text ?? t.title,
            brief:
              '仅你是执行者。先 ack 派工ID 再 ticket 工单ID，用 status 核对 instructions。执行前查 requirements，原单冲突用 requirement-check 报 conflict。未完成报 progress 或 blocked，交齐证据且核对所有强制要求后才可 ready。继续值守并处理总工退回。',
            at: nowIso(),
          })
          a.launches++
          await tx.query('UPDATE tickets SET assignments=$1, updated_at=now() WHERE id=$2', [JSON.stringify(t.assignments), ticketId])
        }
        return true
      }
      case 'broadcast':
        await tx.query(`INSERT INTO agent_messages (project_id,agent_id,kind,payload)
          SELECT project_id,id,'message',$2 FROM agents WHERE project_id=$1 AND status='active' AND id IS DISTINCT FROM $3::uuid`,
          [pid, JSON.stringify(p), p.sender ?? null])
        return true
      case 'relay':
      case 'notice': {
        let target = p.router
        if (p.report) {
          const r = p.report as { ticketId: string; reportAt: string }
          const active = (
            await tx.query(
              "SELECT mandate->>'router' AS router FROM tickets WHERE id=$1 AND project_id=$2 AND ended IS NULL AND latest_report->>'at'=$3",
              [r.ticketId, pid, r.reportAt],
            )
          ).rows[0]
          if (!active && r.reportAt) return true
          target = active?.router ?? target
        }
        if (p.evalId) {
          const active = (await tx.query("SELECT meta->>'router' AS router FROM threads WHERE project_id=$1 AND key=$2 AND state->'evaluating'->>'id'=$3 FOR UPDATE", [pid,p.thread,p.evalId])).rows[0]
          if (!active) return true
          target=active.router
        }
        const router = (await tx.query(`SELECT a.id FROM agents a JOIN projects p ON p.id=a.project_id
          WHERE a.project_id=$1 AND a.role='router' AND a.status='active'
          AND ($2::text IS NULL OR a.name=$2)
          ORDER BY (a.name = p.settings->>'router') DESC NULLS LAST, a.created_at LIMIT 1`, [pid,target??null])).rows[0]
        if (!router) {
          // Keep durable notices, without blocking other projects behind an absent router.
          if (p.evalId) return true
          await tx.query(`UPDATE effects SET due_at=now()+interval '1 minute' WHERE id=$1`, [row.id])
          return false
        }
        if (p.evalId) {
          const triggers = (await tx.query(`SELECT id,actor_id AS actor,source,text,at FROM triggers
            WHERE project_id=$1 AND id=ANY($2) ORDER BY at,id`, [pid,p.triggerIds])).rows
          await send(String(router.id), 'candidate', {...p, triggers})
        } else await send(String(router.id), row.kind, p)
        return true
      }
      case 'reply':
        await tx.query("UPDATE outbox SET status='sent', sent_at=now() WHERE id=$1 AND status='pending'", [p.outboxId])
        return true
      default:
        throw new Error('未知副作用类型')
    }
  }
}
