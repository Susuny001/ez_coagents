import { firstSnapshot } from './ticket-preview.js'
import { checkCard, checkBadge, requirementsPane, wireRequirements } from './requirements.js'
import { tree, wireTree, actions, evidence } from './task-tree.js'
import { reviewPane } from './review.js'
import { mountTimeline } from './timeline.js'
import '../../web/shared.css'
import './desk.css'
import {
  $,
  brand,
  icon,
  avatar,
  api,
  roles,
  escape as e,
  message,
  handle,
  copyButton,
  localPath,
  backLink,
} from '../../web/ui.js'
import { mountBoard } from './project-board'

const id = window.__ST_PROJECT__
const root = '/app/' + id
const projectApi = '/api/projects/' + id
const endpoint = '/__dsh_a2a/superagent'
const stateUrl = () => endpoint + (tab === 'overview' ? '?view=overview' : '')
let params = new URLSearchParams(location.search)
const pages = {
  overview: ['grid', '项目总览'],
  tickets: ['list', '需求与工单'],
  timeline: ['clock', '工作时间轴'],
  review: ['review', '待我处理'],
  requirements: ['done', '补充要求'],
  messages: ['chat', '私信'],
  judge: ['review', '最终交付审查'],
  chat: ['chat', '项目讨论'],
  team: ['people', '团队成员'],
  canvas: ['flow', '团队画布'],
  github: ['git', 'GitHub 仓库'],
  activity: ['clock', '运行记录'],
  help: ['help', '使用指南'],
}
let tab =
  params.get('mode') === 'plan'
    ? 'canvas'
    : Object.hasOwn(pages, params.get('tab'))
      ? params.get('tab')
      : 'overview'
let current = location.pathname + location.search
let agentLink = '/agent/' + id + '?from=' + encodeURIComponent(current)
const link = (key) => root + '?tab=' + key
const ticketLink = (t) =>
  link('tickets') +
  '&ticket=' +
  encodeURIComponent(t.id) +
  '&from=' +
  encodeURIComponent(params.has('ticket') ? localPath(params.get('from'), link('tickets')) : current)
const scope = { 'X-Project-Id': id }
const control = (action, body = {}) => api(endpoint, { action, ...body }, { headers: scope })
const stamp = (iso) =>
  !iso
    ? ''
    : new Date(iso).toLocaleString('zh-CN', {
        month: 'numeric',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      })
const pill = (label, tone) => `<span class="chip ${tone}"><i class="dot"></i>${label}</span>`
const empty = (symbol, title, description, action = '') =>
  `<div class="empty">${icon(symbol)}<h3>${title}</h3><p>${description}</p>${action}</div>`
const btn = (url, symbol, title, style = '') =>
  `<a class="btn ${style}" href="${e(url)}">${icon(symbol)}${title}</a>`
const more = (url, label = '查看全部') => `<a class="inline more" href="${e(url)}">${label}${icon('chevron')}</a>`
let monitor,
  me,
  project,
  data,
  tag,
  reading = false,
  invitationUrl = ''
const active = () => data.agents.filter((a) => a.status === 'active')
const router = () =>
  active().find((a) => a.role === 'router' && a.name === data.settings.router) ??
  active().find((a) => a.role === 'router')
const workers = () => active().filter((a) => a.role === 'worker')
const needs = (t) => !t.ended && t.stage?.stage === 'person'
const needsHuman = (t) =>
  needs(t) && (t.kind || !t.router || (t.latestReport?.state !== 'ready' && t.check?.state !== 'conflict'))
const pending = () => data.threads.filter((h) => h.key !== 'web:general' && (h.evaluating || h.queued.length))
const requestButton = `<button class="primary" data-request>${icon('plus')}交给总工</button>`
let addAI = btn(agentLink, 'bot', '接入 AI')
const nav = (key) =>
  `<a class="nav-item" ${tab === key ? 'aria-current="page"' : ''} href="${link(key)}">${icon(pages[key][0])}${pages[key][1]}${key === 'messages' ? '<span id="unread" hidden></span>' : key === 'review' ? '<span id="count" hidden></span>' : ''}</a>`
function frame() {
  document.title = pages[tab][1] + ' · ' + project.name
  $('app').innerHTML = `<aside class="sidebar">${brand}
    <a class="project" href="/home" title="切换项目"><span class="project-mark">${icon('folder')}</span><strong>${e(project.name)}</strong>${icon('chevron')}</a>
    <button class="ghost" id="menu" aria-controls="navigation" aria-expanded="false" aria-label="展开导航">${icon('menu')}</button>
    <nav id="navigation" aria-label="项目导航">
      <small>工作台</small>${['overview', 'tickets', 'requirements', 'timeline', 'review', 'judge', 'messages', 'chat'].map(nav).join('')}
      <small>协作</small>${['team', 'canvas', 'github', 'activity'].map(nav).join('')}
      <a class="nav-item" href="${e(agentLink)}">${icon('bot')}接入 AI</a>
      ${nav('help')}
    </nav>
    <div class="profile">${avatar(me.user.name)}<div><b>${e(me.user.name)}</b><small>${project.owner ? '项目负责人' : '项目成员'}</small></div>
      <button id="logout" class="ghost" title="退出登录" aria-label="退出登录">${icon('logout')}</button></div>
    </aside>
    <div class="surface">
      <header class="bar"><a href="/home" class="inline">${icon('back')}我的项目</a><span>/</span><b>${e(project.name)}</b>
        <div class="spacer"></div><small id="sync"></small><button class="ghost" id="refresh" aria-label="刷新" title="刷新">${icon('refresh')}</button>
      </header>
      <main><div id="msg" hidden role="status"></div>
        <div id="content"><p class="sub">正在同步工单…</p></div>
      </main>
    </div>
    <dialog id="dispatch"></dialog><dialog id="modal"><form id="request">
      <div class="between"><h2>交给总工</h2><button class="ghost" aria-label="关闭" id="close" type="button">${icon('close')}</button></div>
      <label>任务类型<select id="requestMode"><option value="goal">总目标 · 总工全程负责，人类最终验收</option>${project.owner ? '<option value="cycle">定时循环 · 按周期提醒总工</option>' : ''}<option value="request">普通需求 · 先评估，可派给执行者</option></select></label>
      <div class="rv-fields" id="cycleFields" hidden>
        <label>每隔多少小时<input type="number" id="cycleHours" min="1" max="720" step="1" value="12" required></label>
        <label>发单条件<select id="cycleCondition"></select></label>
      </div>
      <label id="goalName">总目标标题<input id="goalTitle" maxlength="240" placeholder="留空使用描述首行"></label>
      <label>接收总工<select id="targetRouter"></select></label><p id="notice" class="sub"></p><label for="goal">希望团队完成什么？</label>
      <textarea id="goal" rows="6" required maxlength="12000" placeholder="描述任务范围、交付物和验收标准。例如：修复手机端导航，提交 PR 并附上测试结果。"></textarea>
      <label id="goalCheck" class="judgeCheck"><input type="checkbox" id="goalJudge">交付前必须通过本项目的全部审查</label>
      <div role="alert" hidden class="msg err" id="error"></div>
      <button class="primary wide">提交给总工 ${icon('arrow')}</button>
    </form></dialog>`
  prepareDispatch()
  $('menu').onclick = () => {
    const open = document.querySelector('.sidebar').classList.toggle('expanded')
    $('menu').setAttribute('aria-expanded', String(open))
    $('menu').setAttribute('aria-label', open ? '收起导航' : '展开导航')
    $('menu').innerHTML = icon(open ? 'close' : 'menu')
  }
  handle($('logout'), async () => {
    await api('/api/auth/logout', {})
    location.replace('/login')
  })
  handle($('refresh'), () => {
    if (tab === 'canvas') return location.reload()
    if (protectedView() && !confirm('刷新会关闭展开的内容，清除未提交的输入和临时链接或密钥。仍要刷新吗？')) return
    return refresh(true)
  })
  $('close').onclick = () => $('modal').close()
  $('content').addEventListener('click', (ev) => {
    if (!ev.target.closest('[data-request]')) return
    ev.preventDefault()
    const selected = routers().find((a) => tab === 'messages' && a.name === activePeer) || router()
    $('targetRouter').innerHTML = selected
      ? choices(routers(), selected.name)
      : '<option value="">尚未接入总工</option>'
    $('cycleCondition').innerHTML =
      '<option value="">每轮都提醒</option>' +
      (data.reviewMode === 'flatbread'
        ? '<option value="3">第三问 · 仅漏审时</option><option value="4">第四问 · 仅漏审时</option>'
        : '')
    $('requestMode').value = ev.target.closest('[data-new-cycle]') ? 'cycle' : 'goal'
    $('request').dataset.key = crypto.randomUUID()
    $('requestMode').onchange = $('targetRouter').onchange = () => {
      const goal = $('requestMode').value === 'goal'
      const cycle = $('requestMode').value === 'cycle'
      $('cycleFields').hidden = !cycle
      $('cycleHours').disabled = !cycle
      $('goalName').hidden = !goal && !cycle
      $('goalCheck').hidden = !goal || !data.reviewMode
      const a = routers().find((a) => a.name === $('targetRouter').value)
      $('notice').textContent = cycle
        ? '保存时先检查一次。未结单只在原单提醒，结单后下轮按条件新建。项目暂停期间不派单。'
        : goal
          ? !a
            ? '请先接入一位总工，或选择普通需求排队。'
            : data.settings.paused
              ? '已暂停接单，请先在团队设置恢复接单。'
              : '由 ' +
                a.name +
                ' 持有总目标。执行者只能认领单独派发的执行单。' +
                (a.sessionEndedAt ? '总工会话已结束，需要重连。' : '')
          : '总工将评估这条需求，可选择执行者接手。'
    }
    $('requestMode').onchange()
    $('error').hidden = true
    $('modal').showModal()
    $('goal').focus()
  })
  handle(
    $('request'),
    async () => {
      const goal = $('requestMode').value === 'goal'
      const cycle = $('requestMode').value === 'cycle'
      if (cycle)
        await call('schedule', {
          title: $('goalTitle').value.trim() || $('goal').value.trim().split('\n')[0].slice(0, 120),
          scope: $('goal').value,
          hours: Number($('cycleHours').value),
          router: $('targetRouter').value,
          question: Number($('cycleCondition').value) || undefined,
          requestId: $('request').dataset.key,
        })
      else if (goal)
        await call('ticket-create', {
          kind: 'goal',
          title: $('goalTitle').value.trim() || $('goal').value.trim().split('\n')[0].slice(0, 120),
          scope: $('goal').value,
          router: $('targetRouter').value,
          requestId: $('request').dataset.key,
          judge: !!data.reviewMode && $('goalJudge').checked,
        })
      else await control('request', { text: $('goal').value, router: $('targetRouter').value || undefined })
      $('modal').close()
      $('request').reset()
      message(
        cycle
          ? '已保存，可在「需求与工单 → 循环工单」管理。'
          : goal
            ? '总目标已交给总工，可在「需求与工单」中展开。'
            : '需求已提交。在「需求与工单」中查看分派进度。',
        true,
      )
      await refresh(true)
    },
    (err) => {
      $('error').hidden = false
      $('error').textContent = err
    },
  )
}
function stage(t) {
  if (t.ended)
    return pill(
      { approved: '已验收', stopped: '已停止', merged: '已合并', closed: '已关闭', dropped: '已放弃' }[
        t.ended.outcome
      ] || '已结束',
      'gray',
    )
  if (t.check?.state === 'conflict') return pill(t.kind || !t.router ? '人类处理' : '总工处理', 'amber')
  if (needs(t))
    return t.stage.action === 'review'
      ? pill(needsHuman(t) ? '待验收' : '总工复核', 'purple')
      : pill(t.attention ? '待回答' : '需处理', 'amber')
  if (t.kind) return pill(t.kind === 'goal' ? '总工负责' : '推进中', 'blue')
  if (t.assignments.at(-1)?.interrupted) return pill('待恢复', 'amber')
  return t.stage?.action === 'queued' ? pill('待认领', 'amber') : pill('执行中', 'blue')
}
function ticket(t) {
  const a = t.kind ? { member: t.router } : t.assignments.at(-1)
  return `<a class="task" href="${e(ticketLink(t))}">
    <div>${stage(t)}</div><div class="summary"><b>${checkBadge(t)} ${t.parentId ? '↳ ' : ''}${e(t.title)}</b>${meter(t)}<small>${e(t.attention?.question || t.latestReport?.summary || t.inputs[0]?.text || t.mandate.scope)}</small></div>
    <div class="assignee">${avatar(a?.member || '?', true)}${e(a?.member)}</div>${icon('chevron')}</a>`
}
function thread(h) {
  const first = h.triggers[0]
  const kind = h.decisions[0]?.kind
  return `<details class="thread"><summary>${h.evaluating || h.queued.length ? pill(h.evaluating ? '待评估' : '排队中', 'amber') : pill({ ignore: '未接单', stop: '已停止', unavailable: '已超时' }[kind] || '已处理', 'gray')}
    <span class="summary"><b>${e(first?.text || h.key)}</b><small>${e(first?.actor.id)} → ${e(h.router || '等待总工')} · ${stamp(h.createdAt)}</small></span>${icon('chevron')}</summary>
    <div>${h.triggers.map((m) => `<p>${e(m.text)}</p>`).join('')}
    ${h.evaluating || h.queued.length ? `<form data-route="${e(h.key)}" class="row"><select name="targetRouter">${choices(routers(), h.router)}</select><button value="reroute">更换总工</button><button class="danger" value="withdraw">撤回需求</button>${h.router ? more(contact(h.router), '私聊总工') : addAI}</form>` : `<p class="sub">${e(h.decisions[0]?.reason?.[0]?.text)}</p><button data-requeue="${e(first?.id)}">重新评估</button>`}</div></details>`
}
const online = (a) =>
  a.lastSeenAt &&
  (!a.sessionEndedAt || Date.parse(a.lastSeenAt) > Date.parse(a.sessionEndedAt)) &&
  Date.now() - Date.parse(a.lastSeenAt) < 600000
function person(a, detail = false) {
  const seen = online(a)
  return `<div class="person">${avatar(a.name, !!a.role)}<div class="summary"><b>${e(a.name)}</b><small>${roles[a.role] || '项目成员'} · ${e(a.profile?.title)}${detail && a.lastSeenAt ? ' · ' + stamp(a.lastSeenAt) : ''}</small></div>
    ${a.role && detail && project.owner ? more(agentLink + '&agent=' + encodeURIComponent(a.id), '接续') : ''}${a.name !== me.user.name ? more(contact(a.name), '私聊') : ''}${a.role ? `<small class="inline ${seen ? 'seen' : ''}" ${seen ? 'data-last-seen="' + e(a.lastSeenAt) + '"' : ''}><i class="dot"></i>${seen ? '最近活跃' : a.sessionEndedAt ? '会话结束，可重连' : a.lastSeenAt ? '未活跃' : '待连接'}</small>` : ''}</div>`
}
function repoLine() {
  return data.github
    ? `<a class="inline" target="_blank" rel="noopener noreferrer" href="https://github.com/${e(data.github.repo)}">${e(data.github.repo)} ${icon('arrow')}</a>`
    : '<p class="sub">绑定仓库，将 Issue 和 PR 动态同步到项目。</p>'
}
const heading = (description, actions = '') =>
  `<div class="between heading"><div><h1>${pages[tab][1]}</h1><p class="sub">${description}</p></div><div class="row">${actions}</div></div>`
function onboarding() {
  const ready = router()?.lastSeenAt && workers().some((a) => a.lastSeenAt)
  if (ready && data.tickets.length) return ''
  const items = [
    [router()?.lastSeenAt, '接入总工', '负责评估需求', agentLink],
    [workers().some((a) => a.lastSeenAt), '接入执行者', '负责领取工单', agentLink],
    [data.tickets.length || pending().length, '交给总工', '跟踪交付与验收'],
  ]
  return `<section class="setup card"><h2>开始团队协作</h2><div class="steps">${items.map(([done, label, info, url], i) => `<a ${url ? 'href="' + e(url) + '"' : 'href="#request" data-request'}><span>${done ? icon('check') : i + 1}</span><div><b>${label}</b><small>${info}</small></div></a>`).join('')}</div></section>`
}
function overview() {
  const list = data.tickets
  const groups = [
    ['clock', '待分派', pending().length, 'amber', 'pending'],
    ['play', '执行中', list.filter((t) => !needs(t) && !t.ended).length, 'blue', 'active'],
    ['review', '待我处理', list.filter(needsHuman).length, 'purple', 'review'],
    ['done', '已结束', list.filter((t) => t.ended).length, 'green', 'done'],
  ]
  const latest = [...list].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
  return (
    heading('跟踪需求、分派进度和需要你确认的交付。', addAI + dispatchButton() + requestButton) +
    onboarding() +
    routers()
      .filter((a) => !online(a) && list.some((t) => t.kind === 'goal' && !t.ended && t.router === a.name))
      .map(
        (a) =>
          `<p class="msg amber">总工 ${e(a.name)} ${a.sessionEndedAt ? '会话已结束' : '最近无连接'}，总目标仍保留。请在原环境执行 connect，核对 handoff 后用 watch --wait 60 继续巡检，或由负责人在 ${more(link('tickets'), '工单操作')} 交接总工。</p>`,
      )
      .join('') +
    `
    <div class="stats">${groups
      .map(
        ([symbol, title, count, tone, key]) => `<a href="${link('tickets')}&filter=${key}" class="metric card">
      <span class="box ${tone}">${icon(symbol)}</span><div><small>${title}</small><strong>${count}</strong></div></a>`,
      )
      .join('')}</div>
    <div class="columns">
      <div class="stack">
        <section class="card panel"><div class="between"><h2>待我处理</h2>${more(link('review'))}</div>
          ${list.filter(needsHuman).slice(0, 3).map(ticket).join('') || empty('done', '暂无待办', '当执行者需要回答或提交成果时，会出现在这里。')}</section>
        <section class="card panel"><div class="between"><h2>最近动态</h2>${more(link('tickets'), '全部工单')}</div>
        ${pending().slice(0, 3).map(thread).join('') + latest.slice(0, 5).map(ticket).join('') || empty('list', '还没有需求', '提交第一条需求后，可以在这里查看进度。')}</section>
      </div>
      <div class="stack">
        <section class="card panel team"><div class="between"><h2>AI 团队 <small>${active().length}</small></h2>${more(link('team'), '管理')}</div>
          ${
            active()
              .slice(0, 6)
              .map((a) => person(a))
              .join('') || empty('bot', '等待成员接入', '先接入一位总工，让它负责分派任务。')
          }
          ${btn(agentLink, 'plus', '接入 AI 成员', 'wide')}</section>
        <section class="card"><div class="between"><h3 class="inline">${icon('git')} GitHub</h3>${more(link('github'), '设置')}</div>${repoLine()}</section>
      </div>
    </div>`
  )
}
function schedulePanel() {
  return `<section class="card"><div class="between"><h2>循环工单</h2>
  ${project.owner ? '<button class="primary" data-request data-new-cycle>新建循环工单</button>' : ''}</div>
  <p class="sub">未结束的工单会提醒原总工。验收后，下轮按条件重新发单。暂停计划会保留工单。</p>
  ${
    data.schedules
      .map(
        (s) => `<article class="cycle-item">
   <div class="between"><h3>${e(s.title)}</h3>${pill(!s.enabled ? '已暂停' : !s.available ? '总工不可用' : data.settings.paused ? '项目暂停' : '每 ' + s.hours + ' 小时', s.enabled && s.available ? 'blue' : 'gray')}</div>
   <p>${e(s.router)} · ${s.question ? '第' + s.question + '问有漏审时提醒' : '每轮提醒'}${s.enabled ? ' · 下次 ' + stamp(s.next_at) : ''}</p>
   <div class="cycle-note"><small>${s.last_at ? stamp(s.last_at) + ' 巡检' : '等待首次巡检'}</small> ${e(s.last_note || '')}</div>
   <div class="row">${s.ticket_id && data.tickets.some((t) => t.id === s.ticket_id) ? btn(ticketLink({ id: s.ticket_id }), 'list', '查看工单') : ''}
   ${s.question ? btn(link('judge'), 'review', '查看成绩') : ''}
   ${project.owner ? `<button data-period="${s.id}">修改周期</button><button data-cycle="${s.id}">${s.enabled ? '暂停' : '恢复'}</button>` : ''}</div>
  </article>`,
      )
      .join('') || '<p class="sub">尚无循环计划。项目负责人可在「交给总工」里选择「定时循环」。</p>'
  }</section>`
}
function tickets() {
  const board = link('tickets') + '&view=board'
  if (tab === 'tickets' && params.get('view') === 'board')
    return (
      heading(
        '按阶段跟踪派工、认领和验收。',
        btn(link('timeline'), 'clock', '时间轴') +
          btn(link('tickets'), 'list', '列表') +
          dispatchButton() +
          requestButton,
      ) + workflow()
    )
  const filter = tab === 'review' ? 'review' : params.get('filter') || 'all'
  const entries = {
    all: '全部',
    pending: '待分派',
    active: '执行中',
    review: '待我处理',
    done: '已结束',
    cycle: '循环工单 · ' + data.schedules.filter((s) => s.enabled).length,
    other: '未接单',
  }
  const unassigned = data.threads.filter(
    (h) =>
      h.key !== 'web:general' &&
      !h.withdrawn &&
      !h.evaluating &&
      !h.queued.length &&
      h.decisions[0] &&
      !['accept', 'goal'].includes(h.decisions[0].kind),
  )
  const subset = data.tickets.filter(
    (t) => filter === 'all' || filter === (t.ended ? 'done' : needs(t) ? 'review' : 'active'),
  )
  const render = filter === 'all' || filter === 'active' || filter === 'done'
  const reviews = subset.filter((t) => !needsHuman(t))
  const rows =
    (render
      ? tree({ list: subset, ticketLink, stage, owner: project.owner })
      : filter === 'review'
        ? subset
            .filter((t) => !reviews.includes(t))
            .map(ticket)
            .join('') +
          (reviews.length
            ? `<h3>总工复核 · 人类可代审（${reviews.length}）</h3>` + reviews.map(ticket).join('')
            : '')
        : subset.map(ticket).join('')) +
    (['all', 'pending'].includes(filter) ? pending().map(thread).join('') : '') +
    (['all', 'other'].includes(filter) ? unassigned.map(thread).join('') : '')
  return (
    (tab === 'review'
      ? heading('查看问题并回复执行者，或检查成果后验收。')
      : heading(
          '展开目标看分工。点标题看详情，点「操作」编辑、移动或收回误派总单。',
          btn(link('timeline'), 'clock', '时间轴') +
            btn(board, 'grid', '进度看板') +
            dispatchButton() +
            requestButton,
        ) +
        `<div class="tabs">${Object.entries(entries)
          .map(
            ([key, label]) =>
              `<a class="${key === filter ? 'active' : ''}" href="${link('tickets')}&filter=${key}">${label}</a>`,
          )
          .join('')}</div>`) +
    (filter === 'cycle'
      ? schedulePanel()
      : `<div class="card panel">${rows || empty('list', '这里还没有工单', filter === 'all' ? '先提交一条需求，总工接单后会生成工单。' : '有新的进展时，会在这里显示。')}</div>`)
  )
}
function detail() {
  const t = data.tickets.find((t) => t.id === params.get('ticket'))
  const from = localPath(params.get('from'), link('tickets'))
  const originTab = new URL(from, location.origin).searchParams.get('tab')
  const originTitle = originTab === 'tickets' ? '工单列表' : pages[originTab]?.[1] || '项目总览'
  const back = `<a id="return" class="btn ghost" href="${e(from)}">${icon('back')}返回${e(originTitle)}</a>`
  if (!t) return back + empty('list', '找不到这张工单', '请返回工单列表重新选择。')
  const report = t.latestReport
  return `<div class="stack">
    <div class="between">${back} <small>${e(t.id)}</small></div>
    <div><div class="row">${stage(t)}<small>${stamp(t.createdAt)} 创建</small></div><h1>${e(t.title)}</h1></div>
    <div class="columns">
      <div class="stack">
        ${checkCard(t, data.requirements, link('requirements'), stamp)}
        <section class="card"><div class="between"><h2>任务进度</h2><div class="row">${!t.ended ? dispatchButton(t.id) : ''}${actions(t)}</div></div>${meter(t)}
        <div class="row actions">${t.router ? more(contact(t.router), '私聊总工') : ''}${!t.kind ? more(contact(t.assignments.at(-1)?.member), '私聊执行者') : ''}
        ${t.parentId ? more(ticketLink({ id: t.parentId }), '查看上级工单') : ''}${more(link('judge') + '&ticket=' + encodeURIComponent(t.id), t.judge ? '必须通过交付审查' : '提交交付审查')}</div>
        ${tree({ list: data.tickets, root: t.id, ticketLink, stage, owner: project.owner })}</section>
        <section class="card">
          <h2>${report?.state === 'ready' ? '交付结果' : '执行进展'}</h2>
          <p class="prose">${e(report?.summary || t.ended?.reason || (t.kind ? '等待总工更新进展。' : t.assignments.at(-1)?.state === 'pending' ? '等待执行者认领。' : '等待执行者更新进度。'))}</p>
          ${evidence(report?.evidence)}
          <details id="pastReports"><summary>查看汇报历史</summary><div id="reportList"></div></details>
          ${t.attention && !t.ended && t.attention.question !== report?.summary ? `<p class="msg amber">${e(t.attention.question)}</p>` : ''}
          ${
            !t.ended
              ? `<form id="answer"><label for="answerText">${report?.state === 'ready' ? '需要修改？说明退回原因' : '回复或补充要求'}</label>
          <textarea id="answerText" required placeholder="内容将直接送达当前负责人"></textarea>
          <div class="row actions"><button class="${report?.state === 'ready' ? '' : 'primary'}">${report?.state === 'ready' ? '退回修改' : t.kind ? '发送给总工' : '发送给执行者'}</button>
          ${report?.state === 'ready' && ['none', 'passed'].includes(t.check?.state) ? '<button type="button" id="approve" class="primary">验收通过</button>' : ''}</div></form>`
              : ''
          }
        </section>
        <section class="card stack"><h2>任务上下文</h2>
          ${t.inputs.map((m, i) => `<div><small>${i === 0 ? '原始需求' : m.person ? '人工补充' : '协作消息'}</small><p class="prose">${e(m.text)}</p></div>`).join('') || e(t.mandate.scope)}
        </section>
      </div>
      <div class="stack">
        <section class="card"><h2>工单沟通</h2>${messageBox(true, t.kind)}</section>
        <section class="card stack"><h2>${t.kind ? '总工 · ' + e(t.router) : '派工记录'}</h2>${t.kind && t.assignments.length ? '<small>以下为转换前的历史派工</small>' : ''}
          ${t.assignments
            .map(
              (
                a,
              ) => `<div><div class="row">${avatar(a.member, true)}<b>${e(a.member)}</b><small>${a.state === 'ended' ? '已结束' : a.interrupted ? '服务重启，等待恢复' : a.state === 'pending' ? '待认领' : '已认领'}</small></div>
          ${a.report && a.report.at !== report?.at ? `<p class="sub">${e(a.report.summary)}</p>` : ''}</div>`,
            )
            .join('')}
          <div><small>工作范围</small><p>${e(t.mandate.scope)}</p></div>
          ${t.follows.map((f) => `<p>${e(f.thread)} · ${f.closed ? '已关闭' : '跟踪中'}</p>`).join('')}
          ${!t.ended && !t.kind ? `<label>改派给<select id="replacement"><option value="">按负载自动选择</option>${choices(workers())}</select></label>` : ''}
          ${t.ended ? `<p>${e(t.ended.reason)} · ${stamp(t.ended.at)}</p>` : t.kind ? '<button id="stop" class="danger ghost">停止目标和下级任务</button>' : '<div class="row"><button id="retry">重新派工</button><button id="stop" class="danger ghost">停止工单</button></div>'}
        </section>
      </div>
    </div>
  </div>`
}
function team() {
  const invite = project.owner ? '<button id="invite">' + icon('plus') + '邀请朋友</button>' : ''
  return (
    heading('人类成员可以提交需求和验收交付。每个 AI 通过独立身份参与。', invite + addAI) +
    `
    <div class="stack">
      <section class="card" hidden id="invitation"><div class="between"><h3>把邀请链接发给一位朋友</h3><button id="dismissInvite" class="ghost">收起</button></div><p class="sub">7 天内有效，使用一次后失效。</p><pre id="url"></pre><button id="copyInvite">复制邀请链接</button></section>
      <div class="columns">
        <section class="card panel team"><div class="between"><h2>AI 成员</h2>${more(agentLink, '配对与接续')}</div>
          ${
            active()
              .map((a) => person(a, true))
              .join('') || empty('bot', '还没有 AI', '接入总工和执行者，开始分派需求。', addAI)
          }
          <p class="sub">最近活跃表示 10 分钟内有过认证请求。</p>
          <details><summary>总工连接诊断</summary>${routers()
            .map(
              (a) =>
                `<p><b>${e(a.name)}</b><br>上次连接　${stamp(a.sessionStartedAt) || '无记录'}<br>最近请求　${stamp(a.lastSeenAt) || '无记录'}<br>退出标记　${stamp(a.sessionEndedAt) || '无'}<br><small>${a.sessionEndedAt && Date.parse(a.lastSeenAt) > Date.parse(a.sessionEndedAt) ? '退出后仍有认证请求。请用 connect 恢复值守。' : a.sessionEndedAt ? '收到过结束会话请求，原身份仍保留。' : '无退出标记。若长期无请求，请检查原终端和网络。'}</small></p>`,
            )
            .join('')}
          <p>换会话或本地记录丢失时，打开 ${more(agentLink, '接入 AI')}，为原总工点击「接续」。无需更改环境变量。终端本身关闭时，先恢复可执行命令的会话。</p>
          <p>已经配对过的电脑可先用 profiles 查看名称，再用实际名称替换示例中的 Dot。</p>
          <pre>node /tmp/codex-agent.mjs profiles
node /tmp/codex-agent.mjs doctor --as Dot
node /tmp/codex-agent.mjs connect --as Dot
node /tmp/codex-agent.mjs status --as Dot
node /tmp/codex-agent.mjs watch --wait 60 --as Dot</pre><p>处理完消息或等到超时后，重新查 status。先验收积压单，再处理阻塞和空闲成员。</p></details>
        </section>
        <section class="card panel team"><h2>项目成员</h2>${data.people.map((name) => person({ name })).join('')}</section>
      </div>
      ${settingsPanel()}
      <section class="card"><h2>需求分派</h2><p class="sub">每条需求可单独选择总工。切换默认总工不改变现有任务，已有任务在工单树「操作 → 交接总工」中交接。</p>
        <form id="routing"><label for="router">默认总工</label><div class="row"><select id="router" style="max-width:260px">
        ${
          active()
            .filter((a) => a.role === 'router')
            .map((a) => `<option ${a.name === router()?.name ? 'selected' : ''}>${e(a.name)}</option>`)
            .join('') || '<option value="">请先接入总工</option>'
        }
        </select>${project.owner ? '<button>保存总工</button><button type="button" id="pause">' + (data.settings.paused ? '恢复接单' : '暂停接单') + '</button>' : ''}</div></form>
      </section>
    </div>`
  )
}
function github() {
  return (
    heading('通过 Webhook 把 Issue、评论、推送和合并请求送到总工。') +
    `<div class="card stack">
    <h2 class="inline">${icon('git')} ${data.github ? '已绑定仓库' : '连接 GitHub'}</h2>
    ${repoLine()}
    ${data.github ? `<p>已收到 ${Number(data.github.events_received)} 次事件 · ${data.github.last_event_at ? stamp(data.github.last_event_at) : '等待 GitHub 首次投递'}</p>` : ''}
    ${
      project.owner
        ? `<form id="bind"><label for="repo">仓库所有者 / 仓库名</label><input id="repo" required placeholder="owner/repository" value="${e(data.github?.repo)}">
      <button class="primary actions">${data.github ? '重新绑定并更换签名密钥' : '生成 Webhook 配置'}</button></form>`
        : '<p>由项目负责人管理仓库绑定。</p>'
    }
    <div id="hook" hidden><h3>在仓库的 Settings → Webhooks 中添加</h3><p class="sub">Content type 选择 application/json，勾选 Issues、Issue comments、Pull requests、Pull request reviews 和 Pushes。</p>
    <label>Payload URL</label><pre id="payload"></pre><button id="copyUrl">复制地址</button>
    <label>Secret（仅显示一次）</label><pre id="hookSecret"></pre><button id="copySecret">复制密钥</button></div>
    <p class="sub">绑定后，每位执行者仍需在自己的 Codex Cloud 环境里授权访问对应仓库。</p>
  </div>`
  )
}
function chat() {
  const messages = data.threads.find((h) => h.key === 'web:general')?.triggers || []
  return (
    heading('全员可见，AI 会在收件箱收到消息。需要派工时，请单独提交需求。', requestButton) +
    `
    <div class="card stack"><form id="send"><textarea required placeholder="与团队分享进展或讨论方案…" aria-label="讨论内容" id="text"></textarea>
    <button class="primary actions">发送消息</button></form>
    ${
      [...messages]
        .reverse()
        .map(
          (m) =>
            `<div class="discussion">${avatar(m.actor.id, m.actor.source === 'agent')}<div><b>${e(m.actor.id)}</b> <small>${stamp(m.at)}</small><p class="prose">${e(m.text)}</p></div></div>`,
        )
        .join('') || empty('chat', '开始第一次讨论', '发送一条消息，和团队同步项目背景。')
    }</div>`
  )
}
function activity() {
  if (!monitor) return '<p class="sub">正在加载事件…</p>'
  const names = {
    'agent.joined': 'AI 成员加入',
    'agent.session.started': 'AI 会话开始',
    'agent.session.ended': 'AI 会话结束',
    'trigger.received': '收到新消息',
    'eval.started': '提交给总工评估',
    'requirements.changed': '项目要求变更',
    'requirement.checked': '工单自查',
    'ticket.cycle': '定时巡检提醒',
    'ticket.created': '已创建工单',
    'assignment.started': '执行者认领',
    'ticket.ended': '工单结束',
    'ticket.resumed': '工单恢复',
    'report.recorded': '执行者汇报',
    'recovery.completed': '重启后恢复派工',
    'github.event': 'GitHub 事件',
  }
  const warnings = monitor.health
    .map((h) => {
      let title = h.reason || h.session
      if (h.code === 'tickets-queued')
        title = '有工单等待认领，已等待 ' + h.minutes + ' 分钟。请让执行者检查收件箱。'
      if (h.code === 'ticket-quiet') title = '执行者已有 ' + h.minutes + ' 分钟未汇报。请检查会话进度。'
      return `<p class="msg amber">${e(title)} ${h.ticketId ? more(ticketLink({ id: h.ticketId }), e(h.title)) : more(agentLink, '检查连接')}</p>`
    })
    .join('')
  const events = monitor.events
    .map(({ kind, payload: p, at }) => {
      const t = data.tickets.find((t) => t.id === p.ticketId)
      const detail = p.summary || p.actor || p.agent || p.name || p.member || p.event || ''
      return `<div class="discussion"><small>${stamp(at)}</small><div><b>${e(names[kind] || '项目活动')}</b> ${e(detail)}
      ${t ? more(ticketLink(t), e(t.title)) : ''}</div></div>`
    })
    .join('')
  return (
    heading('检查总工连接、滞留工单和最近 40 条项目事件。点击右上角刷新查看最新情况。') +
    `<div class="stack"><section class="card"><h2>运行提醒</h2>${warnings || '<p class="sub">暂无异常或滞留工单。</p>'}</section>
    <section class="card stack"><h2>最近事件</h2>${events || '<p class="sub">还没有项目事件。</p>'}</section></div>`
  )
}
function help() {
  return (
    heading('从组队到交付，按这个顺序开始。') +
    `<div class="stack">${[
      ['邀请朋友', '由负责人在团队页生成一次性邀请链接。成员登录或注册后可以加入项目。', link('team')],
      [
        '接入两种 AI',
        '先创建总工（Router），再创建执行者（Worker）。复制配对指令给对应会话，核对配对码并确认。子代理重启后可在原身份下接续。网站不能自动启动你的 Codex 会话。',
        agentLink,
      ],
      [
        '选择总工，或派给执行者',
        '点「交给总工」建立总目标。工单操作中按顺序添加里程碑，在当前阶段拆分执行单。误派的总单可转为总目标。项目负责人可选中最上层任务交接总工。',
        link('tickets'),
      ],
      ['查看问题和验收', '回复执行者的问题或让它修改交付。核对提交、PR 和测试结果后再点验收通过。', link('review')],
      [
        '给 AI 发指令',
        '私信仅你和对方可见。工单详情里的留言会通知执行者和总工，项目成员可见。运行中的 AI 用 listen 等待消息，收到后用 reply 回复。',
        link('messages'),
      ],
      [
        '看谁在做什么',
        '展开工单和派工查看步骤，点击色条看内容。红色菱形标出异常。跨度包括等待，模型和工具调用只统计执行端上报的 trace。',
        link('timeline'),
      ],
      [
        '指定组长和下级',
        '在团队成员里设置岗位、直属上级和团队指令。组长认领主工单后可将子任务派给直属下级。画布自由分组只改变布局。',
        link('team') + '#roles',
      ],
      [
        '最终交付审查',
        '每个项目单独设置规则。总工用 review 加完整提交号送审，所有检查通过后可登记交付。派给执行者时可勾选强制审查。',
        link('judge'),
      ],
      ['连接仓库（可选）', '绑定 GitHub 后，仓库事件会进入工作台。每位 AI 使用自己的仓库权限。', link('github')],
    ]
      .map(
        ([title, info, url], i) =>
          `<a class="card help" href="${e(url)}"><span class="box purple">${i + 1}</span><div><h2>${title}</h2><p class="sub">${info}</p></div>${icon('chevron')}</a>`,
      )
      .join('')}</div>`
  )
}
const call = (path, body) => api('/__dsh_a2a/' + path, body, { headers: scope })
const choices = (list, current) =>
  list
    .map(
      (a) =>
        `<option value="${e(a.name)}" ${a.name === current ? 'selected' : ''}>${e(a.name)}${a.profile?.title ? ' · ' + e(a.profile.title) : ''}</option>`,
    )
    .join('')
const routers = () => active().filter((a) => a.role === 'router')
const contact = (name) => link('messages') + '&peer=' + encodeURIComponent(name)
const dispatchButton = (parent = '') =>
  `<button data-dispatch="${e(parent)}">${icon('plus')}${parent ? '拆分子任务' : '派给执行者'}</button>`
const related = (id) => data.tickets.filter((c) => c.parentId === id)
function meter(t) {
  const children = related(t.id)
  const completed = children.filter((c) => c.ended && ['approved', 'merged'].includes(c.ended.outcome)).length
  const value = children.length
    ? Math.round((completed / children.length) * 100)
    : t.ended
      ? ['approved', 'merged'].includes(t.ended.outcome)
        ? 100
        : null
      : t.latestReport?.state === 'ready'
        ? 100
        : t.progress
  return `<div class="meter"><span>${t.kind ? (t.kind === 'goal' ? '总目标' : '阶段 ' + t.step) + ' · 总工 ' + e(t.router) : e(t.router || '项目成员') + ' → ' + e(t.assignments.at(-1)?.member)}${children.length ? ' · 子任务通过 ' + completed + '/' + children.length : ''}</span>${value != null ? `<progress max="100" value="${Number(value)}"></progress>${Number(value)}%` : ''}</div>`
}
function workflow() {
  const list = data.tickets
  const lanes = [
    ['待分派', pending()],
    ['待认领', list.filter((t) => !t.ended && t.assignments.at(-1)?.state === 'pending')],
    ['执行中', list.filter((t) => !t.ended && !needs(t) && (t.kind || t.assignments.at(-1)?.state === 'running'))],
    ['待处理', list.filter(needs)],
    ['已结束', list.filter((t) => t.ended)],
  ]
  return `<div class="kanban">${lanes
    .map(
      ([title, items], i) => `<section><h3>${title} <small>${items.length}</small></h3>
   ${items.map((t) => (i ? `<a class="card workcard" href="${e(ticketLink(t))}">${stage(t)}<b>${t.parentId ? '↳ ' : ''}${e(t.title)}</b>${meter(t)}<small>${e(t.attention?.question || t.latestReport?.summary || t.mandate.scope)}</small></a>` : thread(t))).join('') || '<small>暂无</small>'}</section>`,
    )
    .join('')}</div>`
}
let unread = [],
  messageRun = 0,
  activePeer,
  replyTo
function conversations() {
  const contacts = [...active(), ...data.people.filter((n) => n !== me.user.name).map((name) => ({ name }))]
  activePeer = contacts.find((a) => a.name === params.get('peer'))?.name || router()?.name || contacts[0]?.name
  replyTo = null
  return (
    heading(
      '选择成员私聊。对话仅双方可见，发单请使用「交给总工」或「派给执行者」。',
      dispatchButton() + requestButton,
    ) +
    `<div class="mail"><div class="card contacts">${contacts.map((a) => `<a class="contact ${a.name === activePeer ? 'chosen' : ''}" href="${e(contact(a.name))}">${avatar(a.name, !!a.role)}<div><b>${e(a.name)}</b><small>${roles[a.role] || '项目成员'}</small></div><b data-contact="${e(a.name)}"></b></a>`).join('') || addAI}</div>
 <section class="card">${activePeer ? `<div class="between"><h2>${e(activePeer)}</h2><small>一对一 · 私信</small></div>${messageBox(false)}` : empty('chat', '还没有联系人', '先邀请朋友或接入 AI。')}</section></div>`
  )
}
function messageBox(publicTicket, plan) {
  return `<div class="bubble-list" id="history" aria-live="polite"></div><form id="compose">
 <button type="button" id="cancelReply" class="ghost" hidden></button>
 <textarea id="body" required maxlength="12000" placeholder="${publicTicket ? (plan ? '向总工追问，项目成员可见' : '向执行者和总工追问，项目成员可见') : '仅对方可见，输入问题、目标或原始指令'}"></textarea>
 <div class="between"><small>${publicTicket ? '评论不会改变工单状态。' : 'AI 会收到收件箱通知，离线会话需手动启动。'}</small><button class="primary">发送</button></div></form>`
}
let mailRequest
async function refreshMail(poll = false) {
  if (poll && mailRequest) return
  const pending = readMail()
  mailRequest = pending
  try {
    return await pending
  } finally {
    if (mailRequest === pending) mailRequest = null
  }
}
async function readMail() {
  if (document.hidden) return
  const v = ++messageRun
  const ticketId = tab === 'tickets' ? params.get('ticket') : null
  const box = $('history')
  const target = box ? (ticketId ? 'ticket=' + encodeURIComponent(ticketId) : 'peer=' + encodeURIComponent(activePeer)) : ''
  const alerts = await call('sync?view=' + tab + '&' + target)
  if (v !== messageRun) return
  if (me.user.id && alerts.userId !== me.user.id) {
    location.reload()
    return
  }
  const feed = box && (!alerts.stamp || box.dataset.stamp !== alerts.stamp) ? await call('messages?' + target) : null
  if (v !== messageRun) return
  unread = alerts.unread
  if (feed && box === $('history')) {
    const list = feed.messages
    const key = list.map((m) => m.id + '-' + m.readAt).join()
    if (box.dataset.version !== key) {
      const scroll = !box.dataset.version || box.scrollHeight - box.scrollTop - box.clientHeight < 60
      box.dataset.version = key
      box.innerHTML =
        list
          .map((m) => {
            const original = list.find((p) => p.id === m.replyTo)
            return `<div class="bubble ${m.mine ? 'mine' : ''}"><small>${e(m.sender)} · ${stamp(m.at)} ${m.mine && !ticketId ? (m.readAt ? '已读' : '已送达') : ''}</small>
     <div>${original ? `<blockquote>${e(original.text.slice(0, 80))}</blockquote>` : ''}${e(m.text)}</div>
     ${!ticketId && !m.mine ? `<button class="ghost" data-reply="${m.id}">回复</button>` : ''}</div>`
          })
          .join('') || '<p class="sub">还没有消息，发送第一条吧。</p>'
      if (scroll) box.scrollTop = box.scrollHeight
      box.onclick = (ev) => {
        const target = ev.target.closest('[data-reply]')
        if (!target) return
        replyTo = target.dataset.reply
        $('cancelReply').hidden = false
        $('cancelReply').textContent = '回复 ' + list.find((m) => m.id === replyTo).text.slice(0, 30) + ' ×'
        $('body').focus()
      }
    }
    const ids = list.filter((m) => !m.mine && !m.readAt).map((m) => m.id)
    if (!ticketId && ids.length) {
      unread = unread.filter((u) => u.name !== activePeer)
      await call('seen', { ids })
    }
    if (alerts.stamp && v === messageRun) box.dataset.stamp = alerts.stamp
  }
  if (v !== messageRun) return
  const count = unread.reduce((a, b) => a + b.n, 0)
  $('unread').textContent = count || ''
  $('unread').hidden = !count
  document.title = (count ? '(' + count + ') ' : '') + pages[tab][1] + ' · ' + project.name
  for (const el of document.querySelectorAll('[data-contact]'))
    el.textContent = unread.find((u) => u.name === el.dataset.contact)?.n || ''
  return alerts
}
function organisation() {
  const roster = active()
  const leads = roster.filter((a) => a.role === 'router')
  const top = workers().filter((w) => !workers().some((m) => m.name === w.profile?.manager))
  const branch = (a) =>
    `<div class="node">${avatar(a.name, true)}<div><b>${e(a.name)}</b><small>${roles[a.role]} ${e(a.profile?.title)}</small></div>${more(contact(a.name), '私聊')}</div>`
  const tree = (list) =>
    list
      .map(
        (w) =>
          `<div class="twigs">${branch(w)}${workers()
            .filter((x) => x.profile?.manager === w.name)
            .map((x) => '<div class="twigs">' + branch(x) + '</div>')
            .join('')}</div>`,
      )
      .join('')
  const pool = top.filter((w) => !leads.some((m) => m.name === w.profile?.manager))
  return `<section class="card"><div class="between"><h2>汇报关系</h2>${more(link('team') + '#roles', '设置岗位')}</div>
 <p class="sub">总工可派单。只有指定了下级的执行者，才能把自己认领的一级工单拆给下级。下方自由画布仅用于布局和分组。</p>
 <div class="trees">${leads.map((a) => `<div>${branch(a)}${tree(top.filter((w) => w.profile?.manager === a.name))}</div>`).join('')}${pool.length ? `<div><h3>共享执行者</h3>${tree(pool)}</div>` : ''}</div></section>`
}
function settingsPanel() {
  if (!project.owner) return ''
  return `<section class="card" id="roleGuide">
 <div class="between"><h2>角色系统提示词</h2><small>与 connect 和 status 返回的内容一致</small></div>
 <p class="sub">查看三种角色的工作流程。选择具体成员，还可以看到已保存的岗位、项目要求和个人指令。</p>
 <details id="guidePreview"><summary>查看和复制完整提示词</summary>
   <div class="between">
     <select id="guideTarget" aria-label="预览角色或成员">
       <optgroup label="项目角色">
         <option value="role=router">总工 · Router</option>
         <option value="role=worker">执行者 · Worker</option>
         <option value="role=observer">观察员 · Observer</option>
       </optgroup>
       <optgroup label="已接入成员">${active()
         .map(
           (a) => `<option value="member=${encodeURIComponent(a.name)}">${e(a.name)} · ${roles[a.role]}</option>`,
         )
         .join('')}</optgroup>
     </select>
     <div class="row"><small id="guideVersion"></small><button id="copyGuide" class="primary" disabled>复制全文</button></div>
   </div>
   <pre id="guideText" tabindex="0" aria-live="polite"></pre>
   <small>修改下方团队或个人指令并保存后，再次打开这里核对。已连接成员会收到通知，需要运行 status 重读。</small>
 </details>
 </section>
 <section class="card" id="roles"><h2>岗位与上下级</h2>
 <p class="sub">岗位描述职责。将执行者的直属上级设为另一位执行者，即授权后者拆分子任务给他。</p>
 ${
   active()
     .map(
       (
         a,
       ) => `<details class="custom"><summary>${e(a.name)} · ${roles[a.role]} ${e(a.profile?.title)} · ${e(a.profile?.manager || '未指定上级')}</summary>
 <form data-profile="${e(a.name)}"><label>岗位名称<input name="title" value="${e(a.profile?.title)}" maxlength="50" placeholder="算法组长、代码审查、测试…"></label>
 ${
   a.role === 'worker'
     ? `<label>直属上级<select name="manager"><option value="">共享执行者</option>${choices(
         active().filter((x) => x !== a && x.role !== 'observer'),
         a.profile?.manager,
       )}</select></label>`
     : ''
 }
 <label>个人指令<textarea name="prompt" maxlength="4000">${e(a.profile?.prompt)}</textarea></label>
 <button>保存岗位</button></form></details>`,
     )
     .join('') || addAI
 }</section>
 <section class="card"><h2>团队目标与角色指令</h2><p class="sub">保存后发送提醒。AI 用 connect 或 status 读取，平台会校验权限。</p>
 <form id="rules">${Object.entries({
   goal: '项目目标与原始要求',
   routerPrompt: '总工指令',
   workerPrompt: '执行者指令',
   observerPrompt: '观察员指令',
   delivery: '验收标准',
 })
   .map(([k, v]) => `<label>${v}<textarea maxlength="4000" name="${k}">${e(data.settings[k])}</textarea></label>`)
   .join('')}
 <button class="primary">保存并通知团队</button></form></section>`
}
function judge() {
  return (
    heading('按本项目的规则检查提交，所有检查通过后可登记最终交付。') +
    '<div id="judgePane" class="stack">正在读取审查记录…</div>'
  )
}
const loadJudge = (poll = false) => reviewPane({ project, call, data, params, stamp }, poll)
function wireCollab() {
  if ($('compose')) {
    $('cancelReply').onclick = () => {
      replyTo = null
      $('cancelReply').hidden = true
    }
    handle($('compose'), async () => {
      const body = $('body')
      await call('messages', {
        text: body.value,
        ...(tab === 'messages' ? { to: activePeer, replyTo } : { ticketId: params.get('ticket') }),
      })
      if (body === $('body')) {
        body.value = ''
        $('cancelReply').click()
        await refreshMail()
        $('history').scrollTop = $('history').scrollHeight
      }
    })
  }
  for (const el of document.querySelectorAll('[data-route]'))
    handle(el, async (ev) => {
      const withdraw = ev.submitter.value === 'withdraw'
      if (withdraw && !confirm('撤回后总工无法继续接单。确认？')) return
      await control(withdraw ? 'withdraw' : 'reroute', {
        router: el.elements.targetRouter.value,
        thread: el.dataset.route,
      })
      await refresh(true)
    })
  for (const el of document.querySelectorAll('[data-profile]'))
    handle(el, async () => {
      await call('profile', { manager: '', ...Object.fromEntries(new FormData(el)), name: el.dataset.profile })
      message('已保存并发送岗位通知', true)
      await refresh(true)
    })
  if ($('guidePreview')) {
    const panel = $('guidePreview'),
      select = $('guideTarget'),
      text = $('guideText'),
      copy = $('copyGuide')
    let request = 0
    const preview = async () => {
      const current = ++request
      copy.disabled = true
      $('guideVersion').textContent = ''
      text.textContent = '正在读取指令…'
      try {
        const view = await call('instructions?' + select.value)
        if (request !== current || !panel.isConnected) return
        text.textContent = view.instructions
        text.scrollTop = 0
        $('guideVersion').textContent = '版本 ' + view.instructionsVersion
        copy.disabled = false
      } catch (err) {
        if (current === request) text.textContent = err.message
      }
    }
    panel.ontoggle = () => {
      if (panel.open) preview()
    }
    select.onchange = preview
    copyButton(copy, text)
  }
  if ($('rules'))
    handle($('rules'), async (ev) => {
      await control('settings', { settings: Object.fromEntries(new FormData(ev.target)) })
      message('团队指令已更新，已向 AI 发送通知', true)
      await refresh(true)
    })
  if ($('judgePane')) loadJudge().catch((err) => message(err.message))
  if ($('history')) refreshMail().catch((err) => message(err.message))
  if (location.hash === '#roles') $('roles')?.scrollIntoView()
}

function prepareDispatch() {
  $('content').addEventListener('click', (ev) => {
    const button = ev.target.closest('[data-dispatch]')
    if (!button) return
    openDispatch(button.dataset.dispatch)
  })
}
function openDispatch(parentId) {
  const parent = data.tickets.find((t) => t.id === parentId)
  const dialog = $('dispatch')
  const key = crypto.randomUUID()
  dialog.innerHTML = `<form id="issue"><div class="between"><h2>${parent ? '拆分子任务' : '派给执行者'}</h2><button type="button" class="ghost" id="closeIssue">${icon('close')}</button></div>
    <p class="sub">${parent ? '上级工单 · ' + e(parent.title) : '直接创建工单送达指定执行者，无需先提交需求。'}</p>
    <label>工单标题<input name="title" required maxlength="240"></label>
    <label>执行者<select name="member" required><option value="">请选择执行者</option>${choices(workers())}</select></label>
    ${!workers().length ? addAI : ''}
    ${parent ? '' : `<label>跟进总工<select name="router"><option value="">项目默认</option>${choices(routers(), router()?.name)}</select></label>`}
    <label>工作范围和验收要求<textarea name="scope" maxlength="12000" required></textarea></label>
    <label class="judgeCheck"><input type="checkbox" name="verify">交付前必须通过本项目设置的全部审查</label>
    <div class="msg err" hidden id="issueError"></div><button class="primary wide">创建并派发</button></form>`
  $('closeIssue').onclick = () => dialog.close()
  handle(
    $('issue'),
    async (ev) => {
      const form = Object.fromEntries(new FormData(ev.target))
      if (!form.router) delete form.router
      const r = await call('ticket-create', { ...form, judge: !!form.verify, parentId, requestId: key })
      dialog.close()
      message('派单成功 · ' + r.ticketId + ' → ' + r.assignee + '，等待认领。', true)
      await refresh(true)
    },
    (err) => {
      $('issueError').hidden = false
      $('issueError').textContent = err
    },
  )
  dialog.showModal()
}

function wire() {
  if (tab === 'requirements') wireRequirements({ data, call, refresh })
  for (const b of document.querySelectorAll('[data-period],[data-cycle]'))
    handle(b, async () => {
      const s = data.schedules.find((x) => x.id === (b.dataset.period || b.dataset.cycle))
      if (b.dataset.period) {
        const hours = prompt('从现在起，每隔多少小时巡检一次？（1 至 720）', String(s.hours))
        if (!hours) return
        await call('schedule', { id: s.id, hours: Number(hours) })
      } else await call('schedule', { id: s.id, enabled: !s.enabled })
      await refresh(true)
    })
  wireTree({ data, project, call, refresh, choices, routers, dispatchButton, openDispatch })
  wireCollab()
  if ($('return') && !history.state?.from) backLink($('return'), $('return').getAttribute('href'))
  for (const b of document.querySelectorAll('[data-requeue]'))
    handle(b, async () => {
      await control('reevaluate', { trigger_id: b.dataset.requeue })
      await refresh(true)
    })
  if ($('pastReports')) {
    const list = $('reportList')
    $('pastReports').ontoggle = async (ev) => {
      if (!ev.target.open) return
      list.textContent = '正在读取…'
      try {
        const { records } = await call('reports?ticket=' + encodeURIComponent(params.get('ticket')))
        list.innerHTML =
          records
            .map(
              ({ at, payload: r }) =>
                `<div class="tw-history"><small>${stamp(at)} · ${e(r.actor)} · ${e({ progress: '进展', ready: '交付', failed: '失败', blocked: '阻塞', waiting: '等待', dropped: '放弃' }[r.state] || r.state)}</small><p class="prose">${e(r.summary)}</p>${evidence(r.evidence)}</div>`,
            )
            .join('') || '暂无汇报'
      } catch (err) {
        list.textContent = err.message
      }
    }
  }
  if ($('answer')) {
    const ticket_id = params.get('ticket')
    const t = data.tickets.find((item) => item.id === ticket_id)
    handle($('answer'), async () => {
      await control('answer', { ticket_id, text: $('answerText').value })
      message(t.kind ? '已发送给总工' : '已发送给执行者', true)
      await refresh(true)
    })
    for (const [action, question] of Object.entries({
      approve: '确认已检查交付并通过验收？',
      retry: '结束当前派工并重新分配给执行者？',
      stop: '停止后将撤销执行授权，确认停止？',
    })) {
      if ($(action))
        handle($(action), async () => {
          if (!confirm(question)) return
          await control(action, { ticket_id, member: $('replacement')?.value, reportAt: t.latestReport?.at })
          await refresh(true)
        })
    }
  }
  if ($('send'))
    handle($('send'), async () => {
      await control('message', { text: $('text').value })
      await refresh(true)
    })
  if ($('invite'))
    handle($('invite'), async () => {
      const r = await api(projectApi + '/invites', { kind: 'human' })
      $('url').textContent = invitationUrl = location.origin + '/join/' + r.code
      $('invitation').hidden = false
      $('invite').hidden = true
    })
  if ($('routing')) {
    copyButton($('copyInvite'), $('url'))
    if ($('invite') && invitationUrl) {
      $('url').textContent = invitationUrl
      $('invitation').hidden = false
      $('invite').hidden = true
    }
    $('dismissInvite').onclick = () => {
      invitationUrl = ''
      $('invitation').hidden = true
      $('invite').hidden = false
    }
    $('router').disabled = !project.owner
    handle($('routing'), async () => {
      if (!$('router').value) throw new Error('请先接入总工')
      await control('settings', { settings: { router: $('router').value } })
      message('总工已保存', true)
      await refresh(true)
    })
  }
  if ($('pause'))
    handle($('pause'), async () => {
      await control('settings', { settings: { paused: !data.settings.paused } })
      await refresh(true)
    })
  if ($('bind'))
    handle($('bind'), async () => {
      if (data.github && !confirm('原 Webhook 密钥会立即失效，请同步更新 GitHub 设置。继续吗？')) return
      const r = await api(projectApi + '/github', { repo: $('repo').value })
      $('bind').hidden = true
      $('payload').textContent = location.origin + r.webhookUrl
      $('hookSecret').textContent = r.secret
      copyButton($('copyUrl'), $('payload'))
      copyButton($('copySecret'), $('hookSecret'))
      $('hook').hidden = false
    })
}
function nextPresence() {
  for (const label of document.querySelectorAll('[data-last-seen]')) {
    if (Date.now() - Date.parse(label.dataset.lastSeen) > 600000) {
      label.classList.remove('seen')
      label.innerHTML = '<i class="dot"></i>未活跃'
    }
  }
}
function protectedView() {
  return (
    $('modal').open ||
    $('dispatch').open ||
    document.querySelector(
      '[data-check]:checked,details[open],#judgeKey:not([hidden]),#invitation:not([hidden]),#hook:not([hidden]),form:focus-within',
    ) ||
    [...document.querySelectorAll('main textarea,main input,main select')].some((field) =>
      field.tagName === 'SELECT'
        ? field.selectedIndex > 0 && !field.selectedOptions[0]?.defaultSelected
        : field.value !== field.defaultValue,
    )
  )
}
async function refresh(force = false) {
  if (reading && !force) return
  const version = (reading = Symbol())
  try {
    let nextTag
    if (tab === 'activity') monitor = await api('/__dsh_a2a/monitor', undefined, { headers: scope })
    const next = await api(stateUrl(), undefined, {
      headers: { ...scope, ...(!force && tag ? { 'If-None-Match': tag } : {}) },
      onTag: (value) => {
        nextTag = value
      },
    })
    if (version !== reading) return
    if (!next) {
      nextPresence()
      if (tab === 'timeline') $('timeline')?.controller.tick()
    }
    if (next && !force && protectedView()) {
      $('sync').textContent = '有新动态'
      return
    }
    $('sync').textContent = '已同步'
    if (!next) return
    data = next
    tag = nextTag
    if (!force && tab === 'messages') {
      const contacts = [...active(), ...data.people.filter((n) => n !== me.user.name).map((name) => ({ name }))]
      if (
        JSON.stringify(contacts.map((a) => a.name)) ===
        JSON.stringify([...document.querySelectorAll('[data-contact]')].map((el) => el.dataset.contact))
      )
        return
    }
    await draw()
  } finally {
    if (version === reading) reading = false
  }
}
async function draw() {
  const count = data.tickets.filter(needsHuman).length
  $('count').textContent = count
  $('count').hidden = !count
  const render = {
    overview,
    requirements: () => requirementsPane({ data, heading, link, params, ticketLink, stamp }),
    messages: conversations,
    judge,
    activity,
    team,
    tickets: params.has('ticket') ? detail : tickets,
    review: tickets,
    chat,
    github,
    help,
  }
  if (tab === 'timeline') {
    let host = $('timeline')
    if (!host) {
      $('content').innerHTML =
        heading(
          '展开派工查看步骤，悬停查看耗时，点击查看详情。调用次数仅统计已上报的记录。',
          btn(link('tickets') + '&view=board', 'grid', '进度看板') + dispatchButton(),
        ) + '<section class="timeline" id="timeline">正在加载事件…</section>'
      host = $('timeline')
      host.controller = mountTimeline(host, { ticket: ticketLink, contact, view: timelineView })
    }
    const snapshot = data
    const stream = timelineView.version === snapshot ? timelineView.stream : await call('timeline')
    if (host.isConnected && snapshot === data) {
      timelineView.version = snapshot
      timelineView.stream = stream
      host.controller.update(data.tickets, stream)
    }
  } else if (tab === 'canvas') {
    $('content').innerHTML =
      heading(
        '拖动卡片整理布局，框选成员后可建组。分派角色在团队成员页管理。',
        btn(link('team'), 'people', '成员管理'),
      ) +
      organisation() +
      '<div id="board"></div>'
    await mountBoard($('board'), id)
  } else {
    $('content').innerHTML = render[tab]()
    wire()
  }
}
const timelineView = {}
const drafts = new Map()
function navigate(url, push) {
  const before = current
  const draft = [...document.querySelectorAll('main textarea[id]')].map((el) => [el.id, el.value])
  drafts.set(before, draft)
  if (push) {
    history.replaceState({ ...history.state, scroll: scrollY }, '', location.href)
    history.pushState({}, '', url)
  }
  params = new URLSearchParams(location.search)
  current = location.pathname + location.search
  tab = Object.hasOwn(pages, params.get('tab')) ? params.get('tab') : 'overview'
  agentLink = '/agent/' + id + '?from=' + encodeURIComponent(current)
  addAI = btn(agentLink, 'bot', '接入 AI')
  reading = false
  messageRun++
  frame()
  $('sync').textContent = '同步中'
  if (data.overview && tab !== 'overview') {
    // Never render a detail page (especially an edit form) from summary data.
    refresh(true).catch((err) => {
      $('sync').textContent = '未同步'
      message(err.message)
      $('content').innerHTML = '<p class="sub">未能载入完整项目。请点右上角刷新重试。</p>'
    })
    return
  }
  draw().catch((err) => message(err.message))
  for (const [field, val] of drafts.get(current) || []) if ($(field)) $(field).value = val
  if (location.hash !== '#roles') window.scrollTo(0, history.state?.scroll || 0)
  if (!['canvas', 'judge', 'messages'].includes(tab))
    refresh(tab === 'activity').catch((err) => message(err.message))
  else $('sync').textContent = '已载入'
  if (!$('history')) refreshMail().catch(() => {})
}
async function initialState() {
  // Retry only the initial idempotent read. During a slow retry the existing
  // read-only preview remains usable; a user browsing it keeps control.
  for (let attempt = 0; ; attempt++) {
    try {
      return await api(stateUrl(), undefined, { headers: scope, onTag: value => { tag = value } })
    } catch (error) {
      if (!error.transient || attempt >= 2) return null
      await new Promise(done => setTimeout(done, 1000 * (attempt + 1)))
    }
  }
}
async function start() {
  me = window.__ST_ACCOUNT__ || (await api('/api/me'))
  project = me.projects.find((p) => p.id === id)
  if (!project) return location.replace('/home')
  data = await firstSnapshot(initialState(), {
    app: $('app'),
    name: project.name,
    ticket: tab === 'tickets' ? params.get('ticket') : null,
    read: (query) => api('/__dsh_a2a/ticket-preview?' + query, undefined, { headers: scope }),
  })
  if (!data) return // Read-only mode has no background pollers or write handlers.
  frame()
  if (tab === 'activity') monitor = await call('monitor')
  $('sync').textContent = '已同步'
  await draw()
  // Keep authenticated project data in this tab only. History changes never require a shell round trip.
  history.scrollRestoration = 'manual'
  document.addEventListener('click', (ev) => {
    const a = ev.target.closest('a')
    if (
      !a ||
      a.origin !== location.origin ||
      a.pathname !== root ||
      ev.button ||
      ev.ctrlKey ||
      ev.shiftKey ||
      ev.metaKey ||
      ev.altKey ||
      a.target ||
      a.hasAttribute('data-request') ||
      ev.defaultPrevented
    )
      return
    if (
      tab === 'canvas' ||
      new URL(a.href).searchParams.get('tab') === 'canvas' ||
      new URL(a.href).searchParams.get('mode') === 'plan'
    )
      return
    ev.preventDefault()
    if (a.id === 'return' && history.state?.from === a.href) return history.back()
    const from = location.href
    navigate(a.href, true)
    history.replaceState({ ...history.state, from }, '', location.href)
  })
  window.addEventListener('popstate', () => navigate(location.href, false))
  let judgeRevision, judgeChecked = 0
  const poll = async () => {
    if (document.hidden) return
    const sync = await refreshMail(true)
    if (!sync || document.hidden) return
    if (tab === 'judge' && $('judgeKey') && !$('judgeKey').hidden) return
    if (tab === 'judge') {
      if (judgeRevision === sync.tag && Date.now() - judgeChecked < 60000) return
      await loadJudge(true)
      judgeRevision = sync.tag
      judgeChecked = Date.now()
      return
    }
    if (['help', 'github', 'canvas', 'activity'].includes(tab)) return
    if (sync.tag !== tag) return refresh()
    nextPresence()
    if (tab === 'timeline') $('timeline')?.controller.tick()
    if (!reading) $('sync').textContent = '已同步'
  }
  const tick = () => poll().catch(() => {
    $('sync').textContent = '同步失败，正在重试'
  })
  if (!$('history')) void tick()
  setInterval(tick, 6000)
  document.addEventListener('visibilitychange', tick)
  window.addEventListener('pageshow', (ev) => {
    if (ev.persisted) void tick()
  })
}
start().catch((err) => {
  if ($('msg')) {
    $('sync').textContent = '未同步'
    message(err.message)
    $('content').innerHTML = '<button id="retry" class="primary">重新加载工单</button>'
    $('retry').onclick = $('refresh').onclick = () => location.reload()
    $('refresh').disabled = false
  } else
    $('app').innerHTML =
      `<div class="wrap">${btn('/home', 'back', '返回项目列表')} ${btn(current, 'refresh', '重新加载')}<p class="msg err">${e(err.message)}</p></div>`
})
