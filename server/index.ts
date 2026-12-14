import { runSchedules } from './engine/schedules.js'
import { announceInstructions } from './api/instructions.js'
import {provisionReview} from './engine/review.js'
/**
 * 入口：迁移 → 组装 Engine/Effects/Watchdog/StateView → 路由 → 静态资源 → 监听。
 * 启动时执行 recovery()（重启恢复中断派工）；周期 pass 兼顾 Watchdog 与到期副作用，
 * 写入路径也会即时处理副作用（Serverless 适配：不假设进程常驻，但状态全部在 Neon）。
 */
import { readFileSync, existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadConfig } from './config.js'
import { createDb } from './db.js'
import { Engine } from './engine/engine.js'
import { Effects } from './engine/effects.js'
import { Watchdog } from './engine/watchdog.js'
import { PassClock } from './engine/wake.js'
import { StateView } from './engine/state.js'
import { App } from './api/http.js'
import { registerAuthRoutes } from './api/auth.js'
import { registerWorkbenchRoutes } from './api/workbench.js'
import { registerAgentApi } from './api/agentapi.js'
import { registerGithubRoutes } from './api/github.js'
import { registerAdminRoutes } from './api/admin.js'

const here = dirname(fileURLToPath(import.meta.url))

export async function migrate(db: ReturnType<typeof createDb>): Promise<void> {
  const sql = readFileSync(join(here, '..', 'db', '0001_init.sql'), 'utf8')
  await db.query(sql)
  console.log('[migrate] schema 就绪（幂等）')
}

export async function main(): Promise<void> {
  const cfg = loadConfig()
  const db = createDb(cfg.databaseUrl)

  // 写入后即时处理副作用（Serverless 适配）：engine 提交 → effects 立即跑到期项
  const afterWrite = (): void => {
    void effects.processDue().catch(err => console.error('[effects]', (err as Error).message))
  }

  const engine = new Engine(db, cfg, { afterWrite })
  const effects = new Effects(db, engine)
  const watchdog = new Watchdog(db, cfg, engine, afterWrite)
  const stateView = new StateView(db, engine)

  const app = new App()
  const baseUrl = cfg.baseUrl

  registerAuthRoutes(app, { db, baseUrl, resetRouting: id => engine.resetRouting(id), afterWrite: id => {
    afterWrite()
    void engine.evaluateDue(id).catch(err => console.error('[eval]', (err as Error).message))
  } })
  registerWorkbenchRoutes(app, { db, engine, stateView, watchdog })
  registerAgentApi(app, { db, engine, effects })
  registerGithubRoutes(app, { db, engine, effects })
  registerAdminRoutes(app, db)

  // ─── 页面路由 ───
  const webRoot = resolve(here, '..', 'web')
  const nexusRoot = resolve(here, '..', 'public')

  const serveFile = (ctx: { res: import('node:http').ServerResponse; path: string; json: (d: unknown, s?: number) => void }, root: string, file: string, type: string): void => {
    const full = join(root, file)
    if (!existsSync(full)) return ctx.json({ error: 'not found', file }, 404)
    const data = readFileSync(full)
    ctx.res.writeHead(200, { 'Content-Type': type, 'Cache-Control': file.startsWith('assets/')?'public, max-age=31536000, immutable':'no-cache' })
    ctx.res.end(data)
  }

  app.get('/', async ctx => { serveFile(ctx, webRoot, 'login.html', 'text/html; charset=utf-8') })
  app.get('/login', async ctx => { serveFile(ctx, webRoot, 'login.html', 'text/html; charset=utf-8') })
  app.get('/home', async ctx => { serveFile(ctx, webRoot, 'home.html', 'text/html; charset=utf-8') })
  app.get('/join/:code', async ctx => { serveFile(ctx, webRoot, 'join.html', 'text/html; charset=utf-8') })
  app.get('/admin', async ctx => { serveFile(ctx, webRoot, 'admin.html', 'text/html; charset=utf-8') })
  app.get('/agent/:projectId', async ctx => {
    serveFile(ctx, webRoot, 'agent.html', 'text/html; charset=utf-8')
  })
  app.get('/app/:projectId', async ctx => {
    // Only the current user's display name and this project's UI metadata
    // enter the shell. Never expose a session token or list other projects.
    if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(ctx.params.projectId)) {
      return ctx.json({ error: '无效的项目地址' }, 404)
    }
    const login = '/login?next=' + encodeURIComponent(ctx.req.url ?? '/home')
    const token = ctx.cookies['st_session']
    if (token == null || !token.startsWith('web_')) {
      ctx.res.writeHead(302, { Location: login })
      ctx.res.end()
      return
    }
    const [valid]=await db.query(`WITH access AS (
      SELECT s.id,s.user_id,u.name,p.name AS project,p.owner_id=s.user_id AS owner,
        EXISTS(SELECT 1 FROM members m WHERE m.project_id=$1 AND m.user_id=s.user_id AND NOT m.suspended) AS allowed
      FROM login_sessions s JOIN users u ON u.id=s.user_id LEFT JOIN projects p ON p.id=$1
      WHERE s.id=$2 AND s.expires_at>now()
    ), switch AS (
      UPDATE login_sessions SET active_project=$1 WHERE id IN(SELECT id FROM access WHERE allowed)
        AND active_project IS DISTINCT FROM $1
    ) SELECT allowed,user_id,name,project,owner FROM access`,[ctx.params.projectId,token])
    if (!valid?.allowed) {
      ctx.res.writeHead(302, { Location: valid?'/home?missing=1':login })
      ctx.res.end()
      return
    }
    // 关键修复：vite base:'./' 产出相对资源路径，在 /app/<uuid> 路径下会解析成
    // /app/assets/…（404）导致整页空白 —— 注入前改写为根绝对路径。
    const bootstrap = JSON.stringify({
      user: { id: valid.user_id, name: valid.name }, projects: [{ id: ctx.params.projectId, name: valid.project, owner: valid.owner }],
    }).replace(/</g, '\\u003c')
    const shell = readFileSync(join(nexusRoot, 'index.html'), 'utf8')
      .replace(/(src|href)="\.\//g, '$1="/')
      .replace('<head>', () => `<head><script>window.__ST_PROJECT__=${JSON.stringify(ctx.params.projectId)};window.__ST_ACCOUNT__=${bootstrap};</script>`)
    ctx.res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
    ctx.res.end(shell)
  })
  app.get('/cli/codex-agent.mjs', async ctx => {
    serveFile(ctx, resolve(here, '..'), 'cli/codex-agent.mjs', 'text/javascript; charset=utf-8')
  })
  app.get('/assets/:file', async ctx => {
    const file = ctx.params.file
    const type = file.endsWith('.js') ? 'text/javascript; charset=utf-8'
      : file.endsWith('.css') ? 'text/css; charset=utf-8'
        : file.endsWith('.svg') ? 'image/svg+xml' : 'application/octet-stream'
    serveFile(ctx, nexusRoot, join('assets', file), type)
  })
  app.get('/web/:file', async ctx => {
    const file = ctx.params.file
    const type = file.endsWith('.css') ? 'text/css; charset=utf-8'
      : file.endsWith('.js') ? 'text/javascript; charset=utf-8'
        : file.endsWith('.svg') ? 'image/svg+xml'
          : file.endsWith('.png') ? 'image/png' : 'text/html; charset=utf-8'
    serveFile(ctx, webRoot, file, type)
  })
  app.get('/healthz', async ctx => ctx.json({ ok: true }))

  // ─── 先绑端口（健康检查立即可用），再后台引导（迁移/恢复/巡检） ───
  app.listen(cfg.port, '0.0.0.0')
  console.log(`[boot] HTTP 已监听 ${cfg.port}，开始后台引导（迁移/恢复/巡检）`)

  await migrate(db)
  await provisionReview(db)
  await announceInstructions(db)

  // ─── 启动恢复 + 周期巡检 ───
  const projects = await db.query(`SELECT id FROM projects`)
  for (const p of projects as Array<Record<string, unknown>>) {
    const pid = String(p.id)
    const recovered = await engine.recovery(pid)
    if (recovered > 0) console.log(`[recovery] 项目 ${pid} 恢复了 ${recovered} 个中断派工`)
  }
  const passClock = new PassClock(db, cfg.launchTimeoutMs)
  let passRunning = false
  const runPass = async (): Promise<void> => {
    if (passRunning || (process.env.MULTI_INSTANCE !== '1' && !passClock.due())) return
    passRunning = true
    try {
      let failed = false
      await runSchedules(db,engine).catch(err=>{ failed = true; console.error('[schedules]',err.message) })
      const all = await db.query(`SELECT id FROM projects`)
      for (const p of all as Array<Record<string, unknown>>) {
        const pid = String(p.id)
        try {
          await watchdog.pass(pid)
          await engine.evaluateDue(pid)
        } catch (err) {
          failed = true
          console.error(`[pass] 项目 ${pid} 巡检失败：${(err as Error).message}`)
        }
      }
      await effects.processDue(80)
      if (!failed) await passClock.arm()
    } finally {
      passRunning = false
    }
  }
  const passTimer = setInterval(() => { void runPass().catch(err => console.error('[pass]', (err as Error).message)) }, cfg.passIntervalMs)
  passTimer.unref?.()
  await runPass()

  console.log(`[boot] Super-agent 协作平台已就绪，端口 ${cfg.port}，pass 间隔 ${cfg.passIntervalMs}ms`)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  void main().catch(err => { console.error(err); process.exit(1) })
}
