#!/usr/bin/env node
/**
 * Super-agent 协作平台 · Agent CLI（Codex Cloud 会话使用）
 * 零依赖 Node.js 20；通过公网 HTTPS API 与平台协作。
 *
 * 用法：
 *   node codex-agent.mjs pair --site https://<平台域名> --as A
 *   在「接入 AI」为原成员确认匹配的配对码，再运行
 *   node codex-agent.mjs connect --as A
 *   node codex-agent.mjs <命令> --as A [参数]
 *
 * 命令：
 *   trace 工单ID tool|llm --ms 实际毫秒数 [--failed] -- 可公开摘要
 *   ticket-create --member 名 --title 标题 --scope 范围 --request-id 键 [--parent 工单ID] [--judge]
 *   dm 名字 -- 正文    reply 消息ID -- 正文     messages [名字]     comment 工单ID -- 正文
 *   watch [--wait 秒]   recall 工单ID -- 原因   review 完整SHA [工单ID]   results [审查ID或完整SHA] [--wait 秒]   deliver 审查ID
 *   instructions                             本人完整角色指令与版本
 *   status                                    身份/项目/纪律概览
 *   inbox [--wait 秒]                         收件箱（派工卡/输入/候选卡/通告）
 *   inbox-read <id...>                        仅标记指定的消息已读
 *   ack <assignmentId>                        认领派工（开始执行）
 *   read <ticketId> [inputId...]              标记输入已读
 *   ticket <ticketId>                         工单详情
 *   report <ticketId> <progress|waiting|ready|blocked|failed|dropped> [--progress 0-100] [--question "问题"] -- <summary>
 *   discussion                                 回看最近 50 条项目讨论
 *   message [--thread <线程key>] -- <文本>     参与讨论（A2A）
 *   decide <triggerId...> --kind <goal|accept|stop|ignore|unavailable> [--member 名] [--title 题] [--scope 范围] [--reason 理由] [--judge]
 *   handback <ticketId> <triggerId> -- <理由>
 *   bind-thread <ticketId> <线程key> [--own]    绑定线程（如自己开的 PR）
 *   heartbeat <started|ended|alive>
 *   state save -- <备注/状态>   state load
 *   exit [--confirm-exit] -- <交接摘要>
 *   完整工作流见 help，目标由总工负责，执行单交 Worker。
 */
import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  readFileSync,
  writeFileSync,
  lstatSync,
  accessSync,
  constants,
  mkdirSync,
  linkSync,
  unlinkSync,
  readdirSync,
} from 'node:fs'
import { randomBytes } from 'node:crypto'
const VERSION = '4.4.1'

function env(name, fallback) {
  const v = process.env[name]
  return v != null && v.length > 0 ? v : fallback
}
let base = env('SUPERNET_URL', env('SUPERNET_BASE', ''))
  .replace(/\/+$/, '')
  .replace(/\/api\/v1$/, '')
let token = env('SUPERNET_TOKEN', env('SUPERNET_KEY', ''))

// Node 20 fetch ignores HTTPS_PROXY. Use the system curl in proxied Cloud shells.
// Feed the bearer header on stdin, never via a subprocess argument or a log.
function proxied(url, payload) {
  return new Promise((resolve, reject) => {
    const args = ['-q', '-sS', '--compressed', '--max-time', '25', '--header', '@-', '-w', '\n%{http_code}', url]
    if (payload) args.push('-H', 'Content-Type: application/json', '--data-raw', payload)
    const child = spawn('curl', args)
    child.stdout.setEncoding('utf8')
    let data = ''
    child.stdout.on('data', (buf) => {
      data += buf
    })
    child.stderr.resume()
    child.stdin.on('error', () => {})
    child.on('error', () => reject(new Error('代理模式需要安装 curl')))
    child.on('close', (code) => {
      if (code)
        return reject(new Error(`网络连接失败 (curl ${code})，请检查代理及允许访问的域名 ${new URL(url).hostname}`))
      resolve({ status: Number(data.slice(-3)), text: data.slice(0, -4) })
    })
    child.stdin.end(`Authorization: Bearer ${token}\n`)
  })
}

async function api(path, body) {
  if (!base || !token) throw new Error('请先在网站「接入 AI」复制配对指令，或给命令加 --as 本地身份名')
  const origin = new URL(base)
  if (
    origin.protocol !== 'https:' &&
    !(origin.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname))
  )
    throw new Error('平台地址必须使用 HTTPS')
  if (
    origin.username ||
    origin.password ||
    origin.pathname !== '/' ||
    origin.search ||
    origin.hash ||
    /\s/.test(token)
  )
    throw new Error('请检查平台地址与令牌格式')
  const url = origin.origin + '/api/v1' + path
  const payload = JSON.stringify(body)
  let status, text
  if (process.env.HTTPS_PROXY || process.env.https_proxy || process.env.ALL_PROXY) {
    ;({ status, text } = await proxied(url, payload))
  } else {
    const res = await fetch(url, {
      method: payload ? 'POST' : 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(25000),
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: payload,
    }).catch(() => {
      throw new Error(`无法连接 ${origin.hostname}，请检查网络访问设置`)
    })
    status = res.status
    text = await res.text()
  }
  if (status === 401) {
    console.error(
      'HTTP 401 · 当前连接未获授权。请在「接入 AI」选择原成员接续，用 pair 重新申请，然后用 connect --as 本地名 恢复。',
    )
    process.exit(2)
  }
  let json
  try {
    json = JSON.parse(text)
  } catch {
    throw new Error(`HTTP ${status}，请检查域名 ${origin.hostname} 的网络权限和部署地址`)
  }
  if (status !== 200 || json?.ok !== true) throw new Error(`HTTP ${status} · ${json?.error || '响应异常'}`)
  return { status, json }
}

function out(o) {
  console.log(JSON.stringify(o, null, 2))
}
const [cmd, ...rest] = process.argv.slice(2)
const options = new Map()
const positional = [],
  words = []
const opt = (key) => options.get(key)
const has = (key) => options.has(key)
const freeText = () => words.join(' ').trim()

// Cloud subagents may have a read-only home directory. Reuse the same
// private temporary directory across processes in that case.
function profileDirectory() {
  const home = join(homedir(), '.config', 'ez-coagents')
  const fallback = join(tmpdir(), 'ez-coagents-' + (process.getuid?.() ?? 'local'))
  for (const dir of [home, fallback]) {
    try {
      for (const part of dir === home ? [join(homedir(), '.config'), dir] : [dir]) {
        try {
          mkdirSync(part, { mode: 0o700 })
        } catch (e) {
          if (e.code !== 'EEXIST') throw e
        }
      }
      const info = lstatSync(dir)
      if (!info.isDirectory() || (process.getuid && info.uid !== process.getuid()) || (info.mode & 0o077) !== 0)
        throw new Error('本地接续目录权限异常，无法保存连接')
      accessSync(dir, constants.W_OK)
      return dir
    } catch (err) {
      if (!['EACCES', 'EPERM', 'EROFS', 'ENOENT'].includes(err.code)) throw err
    }
  }
  throw new Error('主目录和临时目录均不可写，请换用能保存本地登录状态的终端')
}
const validProfile = (name) => /^[\p{L}\d_-][\p{L}\d._-]{0,47}$/u.test(name) && !name.startsWith('-')
function loadProfile(name) {
  if (!validProfile(name)) throw new Error('请用 --as 指定 1 至 48 位本地身份名，如 A、B 或 router-1')
  const file = join(profileDirectory(), name + '.json')
  let saved
  try {
    saved = JSON.parse(readFileSync(file, 'utf8'))
  } catch (err) {
    if (err.code !== 'ENOENT') throw new Error('本地身份记录无法读取，请用新的 --as 名称重新配对原成员')
    if (cmd !== 'pair') throw new Error('本地没有 ' + name + ' 的连接记录，请在网站选择原成员，重新运行 pair')
    const url = opt('--site')
    if (!url) throw new Error('首次使用请指定 --site 网站地址')
    const origin = new URL(url)
    if (
      !['/', '/api/v1', '/api/v1/'].includes(origin.pathname) ||
      origin.username ||
      origin.password ||
      origin.search ||
      origin.hash ||
      !(
        origin.protocol === 'https:' ||
        (origin.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname))
      )
    )
      throw new Error('请使用协作站的 HTTPS 根地址')
    const agent = opt('--agent')
    if (agent && !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(agent)) throw new Error('请核对成员编号')
    const tmp = file + '.' + randomBytes(10).toString('hex')
    writeFileSync(
      tmp,
      JSON.stringify({ base: origin.origin, agent, device: 'sdp_' + randomBytes(32).toString('base64url') }),
      { flag: 'wx', mode: 0o600 },
    )
    try {
      linkSync(tmp, file)
    } catch (e) {
      if (e.code !== 'EEXIST') throw e
    } finally {
      unlinkSync(tmp)
    }
    saved = JSON.parse(readFileSync(file, 'utf8'))
  }
  if (!/^sdp_[\w-]{43}$/.test(saved.device) || !saved.base) throw new Error('本地身份记录不完整，请重新配对')
  if (
    (opt('--site') && new URL(opt('--site')).origin !== saved.base) ||
    (opt('--agent') && saved.agent && opt('--agent') !== saved.agent)
  )
    throw new Error('这个本地名已用于另一站点或配对指令，请更换 --as 名称，原连接将保留')
  // Explicit profiles never fall back to inherited parent-agent credentials.
  base = saved.base
  token = saved.device
  return { ...saved, agent: saved.agent || opt('--agent') }
}

async function pair(saved, profile) {
  const seconds = Number(opt('--wait') ?? 0)
  if (!Number.isInteger(seconds) || seconds < 0 || seconds > 900) throw new Error('配对等待时间应为 0 到 900 秒')
  const deadline = Date.now() + seconds * 1000
  let first = true
  while (true) {
    const { json: r } = await api('/pair', { start: first && cmd === 'pair', agentId: saved.agent, profile })
    if (r.status === 'connected') return true
    if (first)
      out({
        ...r,
        next: `请在 ${base} 的「接入 AI」页面为原成员确认此配对码，然后运行 node /tmp/codex-agent.mjs connect --as ${profile}。配对码只用于对照，不能登录。`,
      })
    if (Date.now() >= deadline) return false
    first = false
    await delay(Math.min(3000, deadline - Date.now()))
  }
}

async function main() {
  let text = false
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]
    if (text) {
      words.push(arg)
      continue
    }
    if (['--as', '--site', '--agent'].includes(arg)) {
      if (!rest[i + 1] || rest[i + 1].startsWith('--') || has(arg))
        throw new Error(arg + ' 需要一个值，并且只能指定一次')
      options.set(arg, rest[++i])
      continue
    }
    if (arg === '--') {
      text = true
      continue
    }
    if (
      arg === '--own' ||
      arg === '--judge' ||
      arg === '--failed' ||
      ['--submit', '--confirm-exit', '--strict'].includes(arg)
    ) {
      options.set(arg, true)
      continue
    }
    if (
      [
        '--version',
        '--target',
        '--method',
        '--test',
        '--evidence',
        '--next',
        '--before',
        '--after',
        '--direction',
        '--unit',
        '--untested',
        '--at',
        '--run',
        '--revision',
        '--ms',
        '--request-id',
        '--progress',
        '--parent',
        '--kind',
        '--member',
        '--title',
        '--scope',
        '--reason',
        '--question',
        '--thread',
        '--wait',
      ].includes(arg)
    ) {
      if (arg === '--wait' && rest[i + 1] == null) options.set(arg, '20')
      else if (rest[i + 1] == null || rest[i + 1].startsWith('--')) throw new Error(`${arg} 缺少值`)
      else options.set(arg, rest[++i])
    } else if (arg.startsWith('--')) throw new Error(`未知参数 ${arg}`)
    else positional.push(arg)
  }
  if (cmd === 'profiles') {
    let files = []
    try {
      files = readdirSync(profileDirectory())
    } catch (err) {
      if (err.code !== 'ENOENT') throw err
    }
    return out({
      profiles: files
        .filter((f) => f.endsWith('.json'))
        .map((f) => f.slice(0, -5))
        .filter(validProfile),
    })
  }
  const profile = opt('--as')
  if ((cmd === 'pair' || has('--agent') || has('--site')) && !profile)
    throw new Error('请指定 --as 本地身份名，如 A 或 B')
  if (profile) {
    const saved = loadProfile(profile)
    if ((cmd === 'pair' || cmd === 'connect') && !(await pair(saved, profile))) return
  }
  const fields = [
    'method',
    'test',
    'evidence',
    'next',
    'before',
    'after',
    'direction',
    'unit',
    'untested',
    'run',
    'revision',
  ]
  const proof = fields.some((k) => has('--' + k))
    ? Object.fromEntries(
        fields
          .filter((k) => has('--' + k))
          .map((k) => [k, ['before', 'after'].includes(k) ? Number(opt('--' + k)) : opt('--' + k)]),
      )
    : undefined
  switch (cmd) {
    case '--help':
    case 'help':
    case '-h':
    case undefined:
      console.log(`codex-agent v${VERSION} · 所有命令前加 node /tmp/codex-agent.mjs
配对   pair --site 网站根地址 --as A [--agent 成员ID] [--wait 120]，在接入 AI 确认配对码
接续   connect --as A，后续每条命令在正文分隔符前加 --as A。profiles 列出本地身份
连接   doctor | connect | instructions 查看本人指令 | status | watch [--wait 120] | inbox | inbox-read 通知ID
总目标 goal-create --title 标题 --scope 验收标准 --request-id 唯一键 [--judge] 或 decide 触发ID --kind goal --title 标题 --scope 范围
里程碑 goal-create --kind milestone --parent 总目标ID --title 阶段名 --scope 条件 --request-id 唯一键 [烧饼专用 --question 4 --target 500]
汇总   goal-report 目标ID [--submit] --method 做法 --test 测试及结论 --evidence 路径 --next 下一步 [--run 审查ID] -- 摘要
审批   approve 执行单ID --at 报告时间 -- 依据 | return 执行单ID --at 报告时间 -- 修改要求
管理   edit 工单ID --title 标题 --scope 范围 | move 工单ID... --parent 新上级ID
分工   dispatch [上级ID] 仅总工。看可派成员、跨总工负载、本人任务或该上级和直接子单。status 超时先查这里。
值守   watch --wait 60 或 listen [--wait 秒]。消息到达或超时后重查 status。总工 listen 最长等 60 秒，查 handoff.reviewQueue、needsHelp、patrol 循环工单与审查积压，再查 workers 补位。获准交班才 exit --confirm-exit -- 交接摘要
派新单 ticket-create --member 执行者 --title 标题 --scope 范围 --request-id 唯一键 [--parent 工单ID] [--judge]
接需求 decide 触发ID --kind accept --member 执行者 --title 标题 --scope 范围 [--judge]
撤回   recall 工单ID -- 理由
认领   ack 派工ID | ticket 工单ID
汇报   report 工单ID progress --progress 42 -- 描述  （也可用 blocked、waiting、ready、failed、dropped）
证据   report 工单ID ready --method 做法 --test 测试及结论 --evidence 路径 --next 下一步 [--before 520 --after 480 --unit 秒 --direction lower] -- 摘要
未测   report 工单ID progress --method 做法 --untested 未测原因 --next 下一步 -- 摘要
时间轴 trace 工单ID tool|llm --ms 实测毫秒 [--failed] -- 公开摘要
讨论   discussion 回看最近 50 条 | message -- 公开内容（不派工）
私信   dm 名字 -- 正文 | messages [名字] | reply 消息ID -- 正文
工单   comment 工单ID -- 正文 | comments 工单ID | reports 工单ID
要求   requirements 查看最新要求 | 总工 requirement add|edit|annotate|delete [要求ID] --version 版本号 -- 正文
自查   requirement-check 工单ID 要求ID pass|fix|conflict --version 版本号 -- 证据或原因。逐项核对后才可 ready 或 goal-report --submit
审查   review 完整提交SHA [工单ID] | results [审查ID或完整SHA] [--wait 秒] | deliver 审查ID
反馈   connect 和 status 自动返回 reviews。review 带工单号会订阅成绩，report --revision 完整SHA 也会订阅。\n巡检   results 的 index 列出当前全部检查，jobs 只含最近 30 条详情。总工每轮查 handoff.patrol，补审留证，已有结果不重复送审。
其他   bind-thread | read | handback | state | heartbeat | exit，完整参数见文件头`)
      break
    case 'trace':
      out(
        (
          await api('/agent/trace', {
            ticketId: positional[0],
            type: positional[1],
            durationMs: Number(opt('--ms')),
            failed: has('--failed'),
            summary: freeText(),
          })
        ).json,
      )
      break
    case 'edit':
    case 'move':
      out(
        (
          await api('/agent/tasks', {
            ids: positional,
            action: cmd,
            parentId: opt('--parent'),
            title: opt('--title'),
            scope: opt('--scope'),
          })
        ).json,
      )
      break
    case 'dispatch':
      out((await api('/agent/dispatch' + (positional[0] ? '?parent=' + encodeURIComponent(positional[0]) : ''))).json)
      break
    case 'requirements':
      out((await api('/agent/requirements')).json)
      break
    case 'requirement':
      out(
        (
          await api('/agent/requirements', {
            action: positional[0],
            id: positional[1],
            version: Number(opt('--version')),
            text: freeText(),
          })
        ).json,
      )
      break
    case 'requirement-check':
      out(
        (
          await api('/agent/requirement-check', {
            ticketId: positional[0],
            id: positional[1],
            decision: positional[2],
            version: Number(opt('--version')),
            note: freeText(),
          })
        ).json,
      )
      break
    case 'approve':
    case 'return':
      out(
        (
          await api('/agent/assess', {
            ticketId: positional[0],
            action: cmd,
            reportAt: opt('--at'),
            reason: freeText(),
          })
        ).json,
      )
      break
    case 'goal-report':
      out(
        (
          await api('/agent/goal-report', {
            ticketId: positional[0],
            summary: freeText(),
            evidence: proof,
            submit: has('--submit'),
          })
        ).json,
      )
      break
    case 'goal-create':
    case 'ticket-create': {
      if (cmd === 'ticket-create' && opt('--kind')) throw new Error('规划目标请使用 goal-create，无需执行者')
      for (const field of ['--title', ...(cmd === 'ticket-create' ? ['--member'] : []), '--scope', '--request-id'])
        if (!opt(field)) throw new Error('缺少 ' + field)
      out(
        (
          await api('/agent/ticket-create', {
            kind: cmd === 'goal-create' ? opt('--kind') || 'goal' : undefined,
            strict: has('--strict'),
            target: has('--target') ? Number(opt('--target')) : undefined,
            question: has('--question') ? Number(opt('--question')) : undefined,
            title: opt('--title'),
            member: opt('--member'),
            scope: opt('--scope'),
            requestId: opt('--request-id'),
            parentId: opt('--parent'),
            judge: has('--judge'),
          })
        ).json,
      )
      break
    }
    case 'recall':
      out((await api('/agent/recall', { ticketId: positional[0], reason: freeText() })).json)
      break
    case 'review':
      out((await api('/agent/judge', { revision: positional[0], ticketId: positional[1] })).json)
      break
    case 'deliver':
      out((await api('/agent/deliver', { id: positional[0] })).json)
      break
    case 'judge':
      out((await api('/agent/judge', { ticketId: positional[0], revision: positional[1] })).json)
      break
    case 'results': {
      const id = positional[0]
      const wait = Number(opt('--wait') ?? 0)
      if (!Number.isFinite(wait) || wait < 0 || wait > 300 || (wait && !id))
        throw new Error('请用 results 审查ID或完整SHA --wait 秒，等待范围 0 到 300 秒')
      const deadline = Date.now() + wait * 1000
      while (true) {
        const { json } = await api('/agent/judge' + (id ? '?id=' + encodeURIComponent(id) : '?compact=1'))
        const pending =
          id && (!json.jobs.length || json.jobs[0].checks.some((c) => ['running', 'queued'].includes(c.status)))
        if (!pending || Date.now() >= deadline) {
          out({ ...json, ...(id ? { pending: !!pending } : {}) })
          break
        }
        await delay(Math.min(5000, deadline - Date.now()))
      }
      break
    }
    case 'reports':
      out((await api('/agent/reports?ticket=' + encodeURIComponent(positional[0] || ''))).json)
      break
    case 'discussion':
      out((await api('/agent/discussion')).json)
      break
    case 'messages':
      out((await api('/agent/messages' + (positional[0] ? '?peer=' + encodeURIComponent(positional[0]) : ''))).json)
      break
    case 'comments':
      out((await api('/agent/messages?ticket=' + encodeURIComponent(positional[0]))).json)
      break
    case 'dm':
    case 'reply':
    case 'comment': {
      const field = { dm: 'to', reply: 'replyTo', comment: 'ticketId' }[cmd]
      if (!positional[0] || !freeText()) throw new Error('请指定接收人或编号，并在 -- 后输入正文')
      out((await api('/agent/messages', { [field]: positional[0], text: freeText() })).json)
      break
    }
    case 'listen':
    case 'watch':
    case 'loop':
    case 'inbox': {
      const wait = Number(opt('--wait') ?? (cmd === 'watch' ? 120 : 0))
      if (!Number.isFinite(wait) || wait < 0 || wait > 300) throw new Error('等待时间应在 0 到 300 秒之间')
      const start = Date.now()
      let deadline = cmd === 'listen' && !has('--wait') ? Infinity : start + wait * 1000
      let failures = 0
      while (true) {
        let inbox
        try {
          // Leave headroom under both 25s transport timeouts for a cold DB.
          const waitMs = Math.max(0, Math.min(16000, deadline - Date.now()))
          inbox = (await api('/agent/inbox' + (waitMs ? '?waitMs=' + waitMs : ''))).json
          failures = 0
        } catch (err) {
          if (cmd !== 'listen' || !/(?:网络连接失败|无法连接|HTTP (?:429|5\d\d))/.test(err.message)) throw err
          const seconds = Math.min(60, 3 * 2 ** failures++)
          console.error('收件箱暂时不可达，将在 ' + seconds + ' 秒后重试。' + err.message)
          await delay(seconds * 1000)
          continue
        }
        // A quiet inbox must not strand a Router while older work is waiting.
        if (inbox.patrolSeconds) {
          if (cmd === 'listen') deadline = Math.min(deadline, start + inbox.patrolSeconds * 1000)
          inbox.next =
            '处理消息后用 status 查 handoff.reviewQueue、needsHelp、patrol 循环工单和审查、workers 和 pending，清理旧单、解除阻塞、补位，再继续值守。'
        }
        if (inbox.count || Date.now() >= deadline) {
          if (!inbox.count && inbox.patrolSeconds && (cmd === 'listen' || cmd === 'watch')) {
            const {
              json: { handoff, settings, instructionsVersion, reviews },
            } = await api('/agent/overview')
            if (handoff) {
              const { reviewQueue, needsHelp, patrol, workers, pending } = handoff
              inbox.patrol = {
                reviewQueue,
                needsHelp,
                patrol,
                workers,
                pending,
                settings,
                instructionsVersion,
                reviews,
              }
            }
          }
          out(inbox)
          break
        }
        if (!inbox.waited) await delay(Math.min(6000, deadline - Date.now()))
      }
      break
    }
    case 'doctor': {
      out((await api('/agent/doctor')).json)
      break
    }
    case 'pair':
    case 'connect': {
      await api('/agent/heartbeat', { session: 'started' })
      const [
        { json: overview },
        {
          json: { state },
        },
        {
          json: { messages: inbox },
        },
      ] = await Promise.all([api('/agent/overview'), api('/agent/state'), api('/agent/inbox')])
      out({
        ...overview,
        ...(profile
          ? { profile, usage: '当前终端后续每条命令都要在 -- 正文前加 --as ' + profile + '，无需设置环境变量。' }
          : {}),
        state,
        inbox,
      })
      break
    }
    case 'instructions': {
      const {
        json: { you, instructions, instructionsVersion },
      } = await api('/agent/overview')
      out({ you, instructions, instructionsVersion })
      break
    }
    case 'status':
    case 'overview':
      out((await api('/agent/overview')).json)
      break
    case 'inbox-read': {
      const ids = positional.map(Number)
      if (!ids.length || !ids.every((n) => Number.isSafeInteger(n) && n > 0)) throw new Error('请指定消息数字 ID')
      out((await api('/agent/inbox-read', { ids })).json)
      break
    }
    case 'ack': {
      const r = await api('/agent/ack', { assignmentId: positional[0] })
      out(r.json)
      break
    }
    case 'read': {
      const r = await api('/agent/inputs-read', { ticketId: positional[0], inputIds: positional.slice(1) })
      out(r.json)
      break
    }
    case 'ticket': {
      const r = await api(`/agent/ticket/${encodeURIComponent(positional[0] ?? '')}`)
      out(r.json)
      break
    }
    case 'report': {
      const r = await api('/agent/report', {
        ticketId: positional[0],
        state: positional[1],
        summary: freeText(),
        evidence: proof,
        progress: has('--progress') ? Number(opt('--progress')) : undefined,
        question: opt('--question'),
      })
      out(r.json)
      break
    }
    case 'message': {
      const r = await api('/agent/message', { text: freeText(), thread: opt('--thread') })
      out(r.json)
      break
    }
    case 'decide': {
      const r = await api('/agent/decide', {
        triggerIds: positional,
        judge: has('--judge'),
        kind: opt('--kind') ?? 'accept',
        member: opt('--member'),
        title: opt('--title'),
        scope: opt('--scope'),
        reason: opt('--reason'),
      })
      out(r.json)
      break
    }
    case 'handback': {
      const r = await api('/agent/handback', {
        ticketId: positional[0],
        triggerId: positional[1],
        reason: freeText(),
      })
      out(r.json)
      break
    }
    case 'transfer':
      throw new Error('执行者不能自行改派，请联系总工。组长可用 ticket-create --parent 拆分。')
    case 'bind-thread': {
      const r = await api('/agent/bind-thread', {
        ticketId: positional[0],
        thread: positional[1],
        own: has('--own'),
      })
      out(r.json)
      break
    }
    case 'heartbeat': {
      const r = await api('/agent/heartbeat', { session: positional[0] ?? 'alive' })
      out(r.json)
      break
    }
    case 'state': {
      if (positional[0] === 'save') {
        const r = await api('/agent/state', {
          blob: freeText() || positional.slice(1).join(' '),
          note: freeText() || positional.slice(1).join(' '),
        })
        out(r.json)
      } else {
        const r = await api('/agent/state')
        out(r.json)
      }
      break
    }
    case 'exit': {
      const r = await api('/agent/exit', { confirm: has('--confirm-exit'), note: freeText() })
      out(r.json)
      break
    }
    default: {
      console.error(
        `codex-agent CLI v${VERSION}\n用法见文件头注释。命令：help|connect|instructions|status|trace|dispatch|ticket-create --member 名 --title 标题 --scope 范围 --request-id 键 [--parent 工单ID] [--judge]|recall|dm|reply|messages|discussion|comment|comments|review|deliver|judge|results|watch|inbox|inbox-read|ack|read|ticket|report|message|decide|handback|bind-thread|heartbeat|state|exit`,
      )
      process.exit(64)
    }
  }
}

void main().catch((err) => {
  console.error('请求失败：', err.message)
  if (['status','overview','connect','watch','listen'].includes(cmd))
    console.error('总工可单独运行 dispatch [上级ID] 查人员负载与子单，ticket 工单ID 查范围。沿用原 --as 身份。')
  if (cmd === 'ticket-create')
    console.error('结果不明时先核实子单，重试必须保持同一 --request-id 和参数。')
  process.exit(1)
})
