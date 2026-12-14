/**
 * Neon PostgreSQL 连接池与事务工具。
 * 用 @neondatabase/serverless 的 WebSocket 隧道（443 端口）：受限出网环境也能用，
 * API 与 pg 兼容（pool.query / client BEGIN-COMMIT）。
 * 池上限 3（Neon 免费套餐友好），空闲即归还。
 */
import { neonConfig, Pool } from '@neondatabase/serverless'
import ws from 'ws'
import { Changes } from './engine/wake.js'

// Pool 走 WebSocket 通道（HTTP fetch 通道无法套代理，也不支持事务）
neonConfig.poolQueryViaFetch = false

// 受限出网环境（如带 HTTPS_PROXY 的沙箱）：WebSocket 经 HTTP CONNECT 隧道；
// 开放环境直接 WSS。两种都走 443 端口。
const proxyUrl = process.env.HTTPS_PROXY ?? process.env.https_proxy ?? ''
if (proxyUrl.length > 0) {
  const { HttpsProxyAgent } = await import('https-proxy-agent')
  const agent = new HttpsProxyAgent(proxyUrl)
  // 注意：驱动以 new constructor(url) 调用，必须用可 new 的普通函数
  neonConfig.webSocketConstructor = function WsThroughProxy(url: string, protocols?: string | string[]) {
    return new ws(url, protocols, { agent })
  } as unknown as typeof WebSocket
  console.log('[db] 已启用 WebSocket 代理')
} else {
  neonConfig.webSocketConstructor = ws as unknown as typeof WebSocket
}

export interface TxQueryResult<T> { rows: T[]; rowCount: number | null }
export type Tx = {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<TxQueryResult<T>>
}

export interface Db {
  pool: Pool
  changes: Changes
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>
  tx<T>(fn: (tx: Tx) => Promise<T>): Promise<T>
}

export function createDb(databaseUrl: string): Db {
  // channel_binding 是 libpq 参数，WS 隧道协议不支持，剥掉
  const url = databaseUrl.replace(/([?&])channel_binding=[^&]*/g, '$1').replace(/[?&]$/, '')
  const pool = new Pool({ connectionString: url, max: 3, connectionTimeoutMillis: 12_000 })
  pool.on('error', (err: Error) => console.error('[db] idle connection:', err.message))
  const changes = new Changes()
  const query = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> => {
    const res = await pool.query(sql, params as never[])
    if (res.rowCount) changes.committed(sql)
    return (res.rows ?? []) as T[]
  }
  const tx = async <T>(fn: (tx: Tx) => Promise<T>): Promise<T> => {
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const writes = new Set<string>()
      const out = await fn({
        async query<R>(sql: string, params: unknown[] = []) {
          const res = await client.query(sql, params as never[])
          if (res.rowCount && res.command !== 'SELECT') writes.add(sql)
          return res as unknown as TxQueryResult<R>
        },
      })
      await client.query('COMMIT')
      for (const sql of writes) changes.committed(sql)
      return out
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {})
      throw err
    } finally {
      client.release()
    }
  }
  return { pool, query, tx, changes }
}
