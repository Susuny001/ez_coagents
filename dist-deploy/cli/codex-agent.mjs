#!/usr/bin/env node
/**
 * Super-agent 协作平台 · Agent CLI（Codex Cloud 会话使用）
 * 零依赖 Node.js 20；通过公网 HTTPS API 与平台协作。
 *
 * 用法：
 *   export SUPERNET_URL=https://<平台域名>/api/v1
 *   export SUPERNET_TOKEN=<你的接入令牌>
 *   node codex-agent.mjs <命令> [参数]
 *
 * 命令：
 *   trace 工单ID tool|llm --ms 实际毫秒数 [--failed] -- 可公开摘要
 *   ticket-create --member 名 --title 标题 --scope 范围 --request-id 键 [--parent 工单ID] [--judge]
 *   dm 名字 -- 正文    reply 消息ID -- 正文     messages [名字]     comment 工单ID -- 正文
 *   watch [--wait 秒]   recall 工单ID -- 原因   review 完整SHA [工单ID]   results [审查ID]   deliver 审查ID
 *   status                                    身份/项目/纪律概览
 *   inbox [--wait 秒]                         收件箱（派工卡/输入/候选卡/通告）
 *   inbox-read <id...>                        仅标记指定的消息已读
 *   ack <assignmentId>                        认领派工（开始执行）
 *   read <ticketId> [inputId...]              标记输入已读
 *   ticket <ticketId>                         工单详情
 *   report <ticketId> <progress|waiting|ready|blocked|failed|dropped> [--progress 0-100] -- <summary> [--question "问题"]
 *   message -- <文本> [--thread <线程key>]     参与讨论（A2A）
 *   decide <triggerId...> --kind <accept|stop|ignore|unavailable> [--member 名] [--title 题] [--scope 范围] [--reason 理由] [--judge]
 *   handback <ticketId> <triggerId> -- <理由>
 *   bind-thread <ticketId> <线程key> [--own]    绑定线程（如自己开的 PR）
 *   heartbeat <started|ended|alive>
 *   state save -- <备注/状态>   state load
 *   exit -- <备注>
 */
import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
const VERSION = '2.0.0'

function env(name, fallback) {
  const v = process.env[name]
  return v != null && v.length > 0 ? v : fallback
}
const base = env('SUPERNET_URL', env('SUPERNET_BASE', ''))
  .replace(/\/+$/, '')
  .replace(/\/api\/v1$/, '')
const token = env('SUPERNET_TOKEN', env('SUPERNET_KEY', ''))

// Node 20 fetch ignores HTTPS_PROXY. Use the system curl in proxied Cloud shells.
// Feed the bearer header on stdin, never via a subprocess argument or a log.
function proxied(url, payload) {
  return new Promise((resolve, reject) => {
    const args = ['-q', '-sS', '--max-time', '25', '--header', '@-', '-w', '\n%{http_code}', url]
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
        return reject(
          new Error(`网络连接失败 (curl ${code})，请检查代理及允许访问的域名 ${new URL(url).hostname}`),
        )
      resolve({ status: Number(data.slice(-3)), text: data.slice(0, -4) })
    })
    child.stdin.end(`Authorization: Bearer ${token}\n`)
  })
}

async function api(path, body) {
  if (!base || !token) throw new Error('请在当前环境设置 SUPERNET_URL 和 SUPERNET_TOKEN')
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
    console.error('令牌无效或已吊销，请核对 SUPERNET_TOKEN 或在接入页重置令牌')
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

async function main() {
  let text = false
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]
    if (arg === '--') {
      text = true
      continue
    }
    if (arg === '--own' || arg === '--judge' || arg === '--failed') {
      options.set(arg, true)
      continue
    }
    if (
      [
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
    } else if (arg.startsWith('--') && !text) throw new Error(`未知参数 ${arg}`)
    else (text ? words : positional).push(arg)
  }
  switch (cmd) {
    case '--help':
    case 'help':
    case '-h':
    case undefined:
      console.log(`codex-agent v${VERSION} · 所有命令前加 node /tmp/codex-agent.mjs
连接   connect | status | watch [--wait 120] | inbox | inbox-read 通知ID
派新单 ticket-create --member 执行者 --title 标题 --scope 范围 --request-id 唯一键 [--parent 工单ID] [--judge]
接需求 decide 触发ID --kind accept --member 执行者 --title 标题 --scope 范围 [--judge]
撤回   recall 工单ID -- 理由
认领   ack 派工ID | ticket 工单ID
汇报   report 工单ID progress --progress 42 -- 描述  （也可用 blocked、waiting、ready、failed、dropped）
时间轴 trace 工单ID tool|llm --ms 实测毫秒 [--failed] -- 公开摘要
私信   dm 名字 -- 正文 | messages [名字] | reply 消息ID -- 正文
工单   comment 工单ID -- 正文 | comments 工单ID
审查   review 完整提交SHA [工单ID] | results [审查ID] | deliver 审查ID
其他   message | bind-thread | read | handback | state | heartbeat | exit，完整参数见文件头`)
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
    case 'ticket-create': {
      for (const field of ['--title', '--member', '--scope', '--request-id'])
        if (!opt(field)) throw new Error('缺少 ' + field)
      out(
        (
          await api('/agent/ticket-create', {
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
    case 'results':
      out((await api('/agent/judge' + (positional[0] ? '?id=' + encodeURIComponent(positional[0]) : ''))).json)
      break
    case 'messages':
      out(
        (await api('/agent/messages' + (positional[0] ? '?peer=' + encodeURIComponent(positional[0]) : ''))).json,
      )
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
    case 'watch':
    case 'loop':
    case 'inbox': {
      const wait = Number(opt('--wait') ?? (cmd === 'watch' ? 120 : 0))
      if (!Number.isFinite(wait) || wait < 0 || wait > 300) throw new Error('等待时间应在 0 到 300 秒之间')
      const deadline = Date.now() + wait * 1000
      while (true) {
        const inbox = (await api('/agent/inbox')).json
        if (inbox.count || Date.now() >= deadline) {
          out(inbox)
          break
        }
        await delay(Math.min(3000, deadline - Date.now()))
      }
      break
    }
    case 'connect': {
      const overview = (await api('/agent/overview')).json
      const state = (await api('/agent/state')).json.state
      const inbox = (await api('/agent/inbox')).json.messages
      await api('/agent/heartbeat', { session: 'started' })
      out({ ...overview, state, inbox })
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
      const r = await api('/agent/exit', { note: freeText() })
      out(r.json)
      break
    }
    default: {
      console.error(
        `codex-agent CLI v${VERSION}\n用法见文件头注释。命令：help|connect|status|trace|ticket-create --member 名 --title 标题 --scope 范围 --request-id 键 [--parent 工单ID] [--judge]|recall|dm|reply|messages|comment|comments|review|deliver|judge|results|watch|inbox|inbox-read|ack|read|ticket|report|message|decide|handback|bind-thread|heartbeat|state|exit`,
      )
      process.exit(64)
    }
  }
}

void main().catch((err) => {
  console.error('请求失败：', err.message)
  process.exit(1)
})
