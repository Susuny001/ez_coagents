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
 *   exit [--confirm-exit] -- <交接摘要>
 *   完整工作流见 help，目标由总工负责，执行单交 Worker。
 */
import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
const VERSION = '3.0.0'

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
    console.error('HTTP 401 · 令牌无效或已吊销，请核对 SUPERNET_TOKEN 或在接入页重置令牌')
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
    } else if (arg.startsWith('--') && !text) throw new Error(`未知参数 ${arg}`)
    else (text ? words : positional).push(arg)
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
连接   doctor | connect | status | watch [--wait 120] | inbox | inbox-read 通知ID
总目标 goal-create --title 标题 --scope 验收标准 --request-id 唯一键 [--judge] 或 decide 触发ID --kind goal --title 标题 --scope 范围
里程碑 goal-create --kind milestone --parent 总目标ID --title 阶段名 --scope 条件 --request-id 唯一键 [烧饼专用 --question 4 --target 500]
汇总   goal-report 目标ID [--submit] --method 做法 --test 测试及结论 --evidence 路径 --next 下一步 [--run 审查ID] -- 摘要
审批   approve 执行单ID --at 报告时间 -- 依据 | return 执行单ID --at 报告时间 -- 修改要求
管理   edit 工单ID --title 标题 --scope 范围 | move 工单ID... --parent 新上级ID
值守   listen 直到有消息返回。处理后重开，获准交班时 exit --confirm-exit -- 交接摘要
派新单 ticket-create --member 执行者 --title 标题 --scope 范围 --request-id 唯一键 [--parent 工单ID] [--judge]
接需求 decide 触发ID --kind accept --member 执行者 --title 标题 --scope 范围 [--judge]
撤回   recall 工单ID -- 理由
认领   ack 派工ID | ticket 工单ID
汇报   report 工单ID progress --progress 42 -- 描述  （也可用 blocked、waiting、ready、failed、dropped）
证据   report 工单ID ready --method 做法 --test 测试及结论 --evidence 路径 --next 下一步 [--before 520 --after 480 --unit 秒 --direction lower] -- 摘要
未测   report 工单ID progress --method 做法 --untested 未测原因 --next 下一步 -- 摘要
时间轴 trace 工单ID tool|llm --ms 实测毫秒 [--failed] -- 公开摘要
私信   dm 名字 -- 正文 | messages [名字] | reply 消息ID -- 正文
工单   comment 工单ID -- 正文 | comments 工单ID | reports 工单ID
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
    case 'results':
      out((await api('/agent/judge' + (positional[0] ? '?id=' + encodeURIComponent(positional[0]) : ''))).json)
      break
    case 'reports':
      out((await api('/agent/reports?ticket=' + encodeURIComponent(positional[0] || ''))).json)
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
    case 'listen':
    case 'watch':
    case 'loop':
    case 'inbox': {
      const wait = Number(opt('--wait') ?? (cmd === 'watch' ? 120 : 0))
      if (!Number.isFinite(wait) || wait < 0 || wait > 300) throw new Error('等待时间应在 0 到 300 秒之间')
      const deadline = cmd === 'listen' ? Infinity : Date.now() + wait * 1000
      let failures = 0
      while (true) {
        let inbox
        try {
          inbox = (await api('/agent/inbox')).json
          failures = 0
        } catch (err) {
          if (cmd !== 'listen' || !/(?:网络连接失败|无法连接|HTTP (?:429|5\d\d))/.test(err.message)) throw err
          const seconds = Math.min(60, 3 * 2 ** failures++)
          console.error('收件箱暂时不可达，将在 ' + seconds + ' 秒后重试。' + err.message)
          await delay(seconds * 1000)
          continue
        }
        if (inbox.count || Date.now() >= deadline) {
          out(inbox)
          break
        }
        await delay(Math.min(3000, deadline - Date.now()))
      }
      break
    }
    case 'doctor': {
      if (!base) throw new Error('当前终端缺少 SUPERNET_URL，请使用协作站的 HTTPS 地址')
      if (!token) throw new Error('当前终端缺少 SUPERNET_TOKEN，请在原总工环境运行，勿把令牌粘贴到聊天')
      out((await api('/agent/doctor')).json)
      break
    }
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
