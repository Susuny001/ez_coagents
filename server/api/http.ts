/** 极简 HTTP 路由框架：路由表 + JSON 体 + Cookie。零运行时依赖。 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { gzip } from 'node:zlib'
import { createServer } from 'node:http'

export interface Ctx {
  req: IncomingMessage
  res: ServerResponse
  method: string
  path: string
  params: Record<string, string>
  query: URLSearchParams
  rawBody?: string
  body: unknown
  cookies: Record<string, string>
  setCookie(name: string, value: string, opts?: { maxAge?: number; httpOnly?: boolean; path?: string }): void
  json(data: unknown, status?: number): void
  text(data: string, status?: number, contentType?: string): void
  header(name: string, value: string): void
}

type Handler = (ctx: Ctx) => Promise<void> | void

interface Route { method: string; pattern: RegExp; keys: string[]; handler: Handler }

export class App {
  private routes: Route[] = []

  on(method: string, path: string, handler: Handler): void {
    const keys: string[] = []
    const pattern = new RegExp('^' + path.replace(/:[A-Za-z0-9_]+/g, m => { keys.push(m.slice(1)); return '([^/]+)' }) + '$')
    this.routes.push({ method, pattern, keys, handler })
  }

  get(path: string, h: Handler): void { this.on('GET', path, h) }
  post(path: string, h: Handler): void { this.on('POST', path, h) }
  put(path: string, h: Handler): void { this.on('PUT', path, h) }
  delete(path: string, h: Handler): void { this.on('DELETE', path, h) }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://local')
    const path = decodeURIComponent(url.pathname)
    const method = (req.method ?? 'GET').toUpperCase()
    const cookies: Record<string, string> = {}
    const rawCookie = req.headers.cookie
    if (rawCookie != null) {
      for (const part of String(rawCookie).split(';')) {
        const idx = part.indexOf('=')
        if (idx > 0) cookies[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim())
      }
    }
    const setCookies: string[] = []
    const ctx: Ctx = {
      req, res, method, path, params: {}, query: url.searchParams, body: undefined, cookies,
      setCookie(name, value, opts = {}) {
        let c = `${name}=${encodeURIComponent(value)}; Path=${opts.path ?? '/'}`
        if (opts.httpOnly !== false) c += '; HttpOnly; SameSite=Lax'
        if (req.headers['x-forwarded-proto'] === 'https') c += '; Secure'
        if (opts.maxAge != null) c += `; Max-Age=${opts.maxAge}`
        setCookies.push(c)
      },
      json(data, status = 200) {
        const bodyText = JSON.stringify(data)
        const compress = method === 'GET' && bodyText?.length >= 4096 &&
          req.headers['accept-encoding']?.split(',').some(item => /^gzip(?:\s*;\s*q=(?:1(?:\.0*)?|0?\.\d*[1-9]\d*))?$/i.test(item.trim()))
        if (compress) {
          res.setHeader('Content-Encoding', 'gzip')
          res.setHeader('Vary', 'Accept-Encoding')
        }
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...(setCookies.length > 0 ? { 'Set-Cookie': setCookies } : {}) })
        if (compress) gzip(bodyText, { level: 3 }, (err, bytes) => err ? res.destroy(err) : res.end(bytes))
        else res.end(bodyText)
      },
      text(data, status = 200, contentType = 'text/plain; charset=utf-8') {
        res.writeHead(status, { 'Content-Type': contentType, 'Cache-Control': 'no-store', ...(setCookies.length > 0 ? { 'Set-Cookie': setCookies } : {}) })
        res.end(data)
      },
      header(name, value) { res.setHeader(name, value) },
    }
    if (method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE') {
      const chunks: Buffer[] = []
      let size = 0
      await new Promise<void>(resolve => {
        req.on('data', c => { size += c.length; if (size <= 1_500_000) chunks.push(c) })
        req.on('end', resolve)
        req.on('error', resolve)
      })
      const raw = Buffer.concat(chunks).toString('utf8')
      if (size > 1_500_000) return ctx.json({ error: '内容过长' }, 413)
      ctx.rawBody = raw
      if (raw.length > 0) {
        try { ctx.body = JSON.parse(raw) } catch { ctx.body = raw }
      }
    }
    for (const route of this.routes) {
      if (route.method !== method) continue
      const m = route.pattern.exec(path)
      if (m == null) continue
      route.keys.forEach((k, i) => { ctx.params[k] = m[i + 1] ?? '' })
      await route.handler(ctx)
      return
    }
    res.writeHead(404, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: 'not found', path }))
  }

  listen(port: number, host = '0.0.0.0'): void {
    const server = createServer((req, res) => {
      this.handle(req, res).catch(err => {
        console.error('[http]', (err as Error).stack ?? String(err))
        if (res.headersSent === false) {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'internal' }))
        } else res.end()
      })
    })
    server.listen(port, host, () => console.log(`[http] listening on ${host}:${port}`))
  }
}

export function readBody<T = Record<string, unknown>>(ctx: Ctx): T {
  return (ctx.body ?? {}) as T
}
