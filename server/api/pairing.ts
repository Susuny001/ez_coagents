import { createHash, randomBytes } from 'node:crypto'
import type { Db } from '../db.js'
import { readBody, type App, type Ctx } from './http.js'

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
const alphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'
const newCode = () => Array.from(randomBytes(8), (n) => alphabet[n % 32]).join('')

// CLI generates this high-entropy device credential before making a request.
// The short comparison code alone never authenticates an API call.
export function deviceHash(device: string) {
  return /^sdp_[\w-]{43}$/.test(device) ? 'device:' + createHash('sha256').update(device).digest('hex') : null
}

export function registerPairing(app: App, db: Db, me: (ctx: Ctx) => Promise<{ id: string } | null>) {
  app.post('/api/v1/pair', async (ctx) => {
    const header = ctx.req.headers.authorization
    const digest = header?.startsWith('Bearer ') ? deviceHash(header.slice(7)) : null
    if (!digest) return ctx.json({ error: '请用新版 CLI 申请配对' }, 400)
    const b = readBody<{ agentId?: string; start?: boolean; profile?: string }>(ctx)
    if (b.agentId !== undefined && (typeof b.agentId !== 'string' || !uuid.test(b.agentId)))
      return ctx.json({ error: '成员编号格式有误' }, 400)
    const profile = String(b.profile || '').trim()
    if (!/^[\p{L}\d_][\p{L}\d._-]{0,47}$/u.test(profile)) return ctx.json({ error: '请提供本地身份名' }, 400)
    const result = await db.tx(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [digest])
      const current = (
        await tx.query(
          `SELECT a.id,a.name,a.role FROM agents a JOIN members m ON m.id=a.member_id
      WHERE a.token_hash=$1 AND a.status='active' AND NOT m.suspended`,
          [digest],
        )
      ).rows[0]
      const connected = (a: Record<string, unknown>) => ({
        ok: true,
        status: 'connected',
        agentId: a.id,
        agent: a.name,
        role: a.role,
      })
      if (current)
        return !b.agentId || b.agentId === current.id
          ? connected(current)
          : { error: '此本地身份已用于其他成员，请换一个 --as 名称' }
      const pending = async () =>
        (
          await tx.query(
            `SELECT code,profile,target_id,approved_agent,expires_at FROM agent_pairings WHERE device_hash=$1 AND expires_at>now()`,
            [digest],
          )
        ).rows[0]
      let row = await pending()
      if (!row) {
        if (b.start !== true) return { error: '配对已失效，请在当前终端重新运行 pair' }
        // Bound the anonymous queue and remove abandoned requests.
        await tx.query('DELETE FROM agent_pairings WHERE expires_at<=now()')
        const {
          rows: [capacity],
        } = await tx.query(
          'SELECT count(*)::int AS n, count(*) FILTER (WHERE target_id=$1)::int AS target FROM agent_pairings',
          [b.agentId ?? null],
        )
        if (Number(capacity.target) >= 12) return { error: '此成员已有多条配对请求，请先在网页核对或取消' }
        if (Number(capacity.n) >= 2000) return { error: '当前配对请求过多，请稍后重试' }
        for (let attempt = 0; attempt < 3; attempt++) {
          const r = await tx.query(
            `INSERT INTO agent_pairings (device_hash,code,target_id,profile)
          VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING code,profile,target_id,expires_at`,
            [digest, newCode(), b.agentId ?? null, profile],
          )
          if (r.rowCount) {
            row = r.rows[0]
            break
          }
        }
        if (!row) return { error: '未能创建配对请求，请重试' }
      }
      if (b.agentId && row.target_id !== b.agentId)
        return { error: '本地身份已用于另一条配对请求，请换一个 --as 名称' }
      if (!row.approved_agent)
        return { ok: true, status: 'waiting', code: row.code, expiresAt: row.expires_at, profile: row.profile }

      // Lock agent first, matching approval and revocation. Recheck the grant
      // after locking so a stale request cannot supersede a newer handoff.
      const a = (
        await tx.query(
          `SELECT a.id,a.name,a.role,a.project_id FROM agents a JOIN members m ON m.id=a.member_id
     WHERE a.id=$1 AND a.status='active' AND NOT m.suspended FOR UPDATE OF a`,
          [row.approved_agent],
        )
      ).rows[0]
      if (!a) return { error: '成员不可用，请在接入 AI 页面检查状态' }
      const grant = await tx.query(
        `DELETE FROM agent_pairings WHERE device_hash=$1 AND approved_agent=$2
      AND expires_at>clock_timestamp() AND approved_by IN (
        SELECT h.user_id FROM members h JOIN projects p ON p.id=h.project_id JOIN agents a ON a.project_id=p.id
        WHERE a.id=$2 AND NOT h.suspended AND (h.user_id=p.owner_id OR h.user_id=a.created_by)
      ) RETURNING approved_by`,
        [digest, a.id],
      )
      if (!grant.rowCount) return { error: '配对已取消或过期，请重新申请' }
      await tx.query(
        `UPDATE agents SET token_hash=$2,token_hint='',device_profile=$3,paired_at=now(),last_seen_at=now(),session_started_at=now(),session_ended_at=NULL WHERE id=$1`,
        [a.id, digest, row.profile],
      )
      await tx.query(`INSERT INTO events (project_id, kind, payload) VALUES ($1,'agent.paired',$2)`, [
        a.project_id,
        JSON.stringify({ agent: a.name, by: grant.rows[0].approved_by }),
      ])
      await tx.query('UPDATE projects SET version=version+1 WHERE id=$1', [a.project_id])
      return connected(a)
    })
    ctx.json(result, 'error' in result ? 409 : 200)
  })

  app.post('/api/projects/:id/agents/:agentId/pair', async (ctx) => {
    const u = await me(ctx)
    if (!u) return ctx.json({ error: '请先登录' }, 401)
    const { id, agentId } = ctx.params
    const b = readBody<{ code?: string; cancel?: boolean }>(ctx)
    const code = String(b.code || '')
      .replace(/[-\s]/g, '')
      .toUpperCase()
    if (!uuid.test(id) || !uuid.test(agentId) || !/^[A-Z2-9]{8}$/.test(code))
      return ctx.json({ error: '请核对 8 位配对码和成员' }, 400)
    const r = await db.tx(async (tx) => {
      const a = await tx.query(
        `SELECT a.id FROM agents a JOIN projects p ON p.id=a.project_id
      JOIN members m ON m.id=a.member_id JOIN members h ON h.project_id=p.id AND h.user_id=$3
      WHERE p.id=$1 AND a.id=$2 AND a.status='active' AND NOT m.suspended AND NOT h.suspended
      AND (p.owner_id=$3 OR a.created_by=$3) FOR UPDATE OF a`,
        [id, agentId, u.id],
      )
      if (!a.rowCount) return { error: '仅该成员创建者或项目负责人可确认配对' }
      if (b.cancel === true) {
        const removed = await tx.query(
          `DELETE FROM agent_pairings WHERE code=$1 AND (target_id=$2 OR approved_agent=$2)`,
          [code, agentId],
        )
        return removed.rowCount ? { ok: true } : { error: '请求已失效或已完成' }
      }
      const grant = await tx.query(
        `UPDATE agent_pairings SET approved_agent=$2,approved_by=$3
     WHERE code=$1 AND expires_at>now() AND approved_agent IS NULL AND (target_id IS NULL OR target_id=$2) RETURNING code`,
        [code, agentId, u.id],
      )
      if (!grant.rowCount) return { error: '配对码已使用、已过期或与此成员不符' }
      await tx.query('DELETE FROM agent_pairings WHERE approved_agent=$1 AND code<>$2', [agentId, code])
      return { ok: true }
    })
    ctx.json(r, 'error' in r ? 403 : 200)
  })
}
