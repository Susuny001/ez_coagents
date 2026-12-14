import { escape as esc, icon } from '../../web/ui.js'
import './timeline.css'

const minute = 60000
const clock = (t) => new Date(t).toLocaleTimeString('zh-CN', { hour12: false })
const tick = (t) => clock(t) + '.' + String(new Date(t).getMilliseconds()).padStart(3, '0')
const date = (t) =>
  new Date(t).toLocaleString('zh-CN', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
const duration = (ms) => {
  const s = Math.round(ms / 1000)
  if (ms < 1000) return Math.max(0, Math.round(ms)) + '毫秒'
  if (s < 60) return s + '秒'
  if (s < 3600) return Math.floor(s / 60) + '分' + (s % 60) + '秒'
  return Math.floor(s / 3600) + '时' + Math.floor((s % 3600) / 60) + '分'
}
const kinds = {
  'ticket.edit': '修改范围',
  'ticket.move': '移动工单',
  'ticket.handover': '交接总工',
  'ticket.convert': '转换目标',
  'ticket.restore': '恢复记录',
  'ticket.trash': '删除工单',
  'ticket.created': '创建派工',
  'assignment.started': '认领',
  'ticket.reassigned': '改派',
  'ticket.answer': '人工补充',
  'ticket.resumed': '恢复执行',
  'ticket.ended': '结束',
  'trace.llm': '模型调用',
  'trace.tool': '工具调用',
  'judge.finished': '交付审查',
  'review.created': '提交审查',
}
const states = {
  progress: '进展',
  blocked: '受阻',
  failed: '失败',
  ready: '交付',
  waiting: '等待',
  dropped: '放弃',
}
const label = (evt) => states[evt.payload.state] || kinds[evt.kind] || evt.kind

function breakdown(entries) {
  const parts = []
  for (const [kind, title] of [
    ['trace.llm', '模型'],
    ['trace.tool', '工具'],
  ]) {
    const calls = entries.filter((e) => e.evt.kind === kind)
    if (calls.length)
      parts.push(
        title +
          ' ' +
          calls.length +
          ' 次 · 累计 ' +
          duration(calls.reduce((sum, e) => sum + e.evt.payload.durationMs, 0)),
      )
  }
  return parts.length ? '\n' + parts.join('\n') : ''
}

function build(tickets, events, now) {
  const assignments = new Map()
  const tasks = new Map(
    tickets.map((t) => {
      for (const a of t.assignments) assignments.set(a.id, t.id)
      return [
        t.id,
        {
          id: t.id,
          t,
          items: [],
          children: [],
          start: Date.parse(t.createdAt),
          end: t.ended ? Date.parse(t.ended.at) : now,
        },
      ]
    }),
  )
  const items = []
  for (const evt of events) {
    const p = evt.payload
    const task = tasks.get(p.ticketId || assignments.get(p.assignmentId))
    if (!task) continue
    const error =
      p.failed || ['failed', 'blocked', 'dropped'].includes(p.state) || evt.kind === 'assignment.interrupted'
    const tone = error ? 'danger' : evt.kind === 'trace.llm' || evt.kind === 'report.recorded' ? 'purple' : 'teal'
    const end = Math.max(task.start, Date.parse(evt.at))
    const item = {
      id: 'evt-' + evt.id,
      task,
      evt,
      tone,
      summary: p.summary || p.member || p.outcome || '',
      name: label(evt),
      start: Math.max(task.start, end - (p.durationMs || 0)),
      end,
    }
    task.items.push(item)
    items.push(item)
  }
  const roots = []
  for (const task of tasks.values()) {
    const parent = tasks.get(task.t.parentId)
    if (parent) parent.children.push(task)
    else roots.push(task)
  }
  return { roots: roots.sort((a, b) => a.start - b.start), tasks, items: items.sort((a, b) => a.end - b.end) }
}

// Piecewise projection keeps a reversible clock when long gaps are folded.
function scale(start, end, marks, fold) {
  const segments = []
  let from = start,
    x = 0
  for (const to of [...marks, end]) {
    if (to <= from || to > end) continue
    const gap = fold && to - from > 10 * minute
    const width = gap ? 2 * minute : to - from
    segments.push({ from, to, x, width, gap })
    from = to
    x += width
  }
  const pos = (time) => {
    if (time <= start) return 0
    if (time >= end) return 100
    let low = 0,
      high = segments.length - 1
    while (low < high) {
      const mid = (low + high) >> 1
      if (segments[mid].to < time) low = mid + 1
      else high = mid
    }
    const s = segments[low]
    return ((s.x + (s.width * (time - s.from)) / (s.to - s.from)) * 100) / x
  }
  const time = (percent) => {
    const dx = (percent * x) / 100
    const s = segments.find((s) => dx <= s.x + s.width) || segments.at(-1)
    return s.from + ((dx - s.x) * (s.to - s.from)) / s.width
  }
  return { pos, time, gaps: segments.filter((s) => s.gap) }
}

export function mountTimeline(host, options) {
  const view = options.view
  let { range = 0, fold = true, focus = null, selected, pinned = false, section = 0 } = view
  let data,
    records,
    playing = false,
    frame,
    graph,
    pending = false
  const collapsed = view.collapsed ?? new Set()
  const expanded = view.expanded ?? new Set()
  const find = (sel) => host.querySelector(sel)
  const panes = ['概览', '内容', '时间', '关联', '原始记录']
  const rows = new Map()
  const stop = () => {
    cancelAnimationFrame(frame)
    playing = false
    host.style.setProperty('--cursor', '100%')
    host.classList.remove('playing')
    for (const el of host.querySelectorAll('.future')) el.classList.remove('future')
    for (const el of host.querySelectorAll('[data-total]')) el.textContent = el.dataset.total
    if (find('[data-mode="play"]')) find('[data-mode="play"]').textContent = '▷ 回放'
  }
  function play() {
    if (playing) {
      stop()
      if (pending) render()
      return
    }
    const timeline = [...host.querySelectorAll('[data-row]')]
      .map((el) => ({ el, item: rows.get(el.dataset.row) }))
      .sort((a, b) => a.item.start - b.item.start)
    for (const { el } of timeline) el.classList.add('future')
    const counters = [...host.querySelectorAll('.tl-summary strong')]
    for (const el of counters) el.dataset.total = el.textContent
    const points = [...rows.values()].map((v) => ({ at: v.evt ? v.end : v.start, v })).sort((a, b) => a.at - b.at)
    const agents = new Set()
    let line = 0,
      point = 0,
      turns = 0,
      models = 0,
      tools = 0,
      errors = 0
    const started = performance.now()
    const button = find('[data-mode="play"]')
    const loop = (ts) => {
      if (!host.isConnected) return stop()
      const ratio = Math.max(0, Math.min(1, (ts - started) / 15000))
      const now = graph.time(100 * ratio)
      while (line < timeline.length && timeline[line].item.start <= now)
        timeline[line++].el.classList.remove('future')
      while (point < points.length && points[point].at <= now) {
        const v = points[point++].v
        if (v.t?.router) agents.add(v.t.router)
        if (v.assignment) {
          agents.add(v.assignment.member)
          turns++
        }
        if (v.evt?.kind === 'trace.llm') models++
        if (v.evt?.kind === 'trace.tool') tools++
        if (v.tone === 'danger') errors++
      }
      const values = [duration(now - graph.time(0)), agents.size, turns, models, tools, errors]
      counters.forEach((el, i) => {
        if (el.textContent !== String(values[i])) el.textContent = values[i]
      })
      host.style.setProperty('--cursor', 100 * ratio + '%')
      button.textContent = '□ ' + clock(now)
      if (ratio === 1) {
        stop()
        if (pending) render()
      } else frame = requestAnimationFrame(loop)
    }
    playing = true
    host.classList.add('playing')
    frame = requestAnimationFrame(loop)
  }
  function render() {
    stop()
    pending = false
    rows.clear()
    const now = Date.now()
    const { roots, items, tasks } = build(data, records.events, now)
    if (!roots.length) {
      host.innerHTML =
        '<div class="empty"><h3>还没有执行记录</h3><p>提交需求或直接派单后，时间轴会从首次派工开始记录。</p></div>'
      return
    }
    const oldest = roots[0].start
    const newest = Math.max(...[...tasks.values()].map((t) => t.end), ...items.map((i) => i.end))
    const finish = Math.max(oldest + 1000, newest)
    const end = range && focus ? Math.min(finish, focus + range / 2) : finish
    const start = range ? end - range : oldest
    const marks = items
      .flatMap((i) => [i.start, i.end])
      .concat([...tasks.values()].flatMap((t) => [t.start, t.end]))
      .sort((a, b) => a - b)
    graph = scale(start, end, marks, fold && !range)
    const { pos, time, gaps } = graph
    const visible = items.filter((i) => i.end >= start && i.start <= end)
    const agents = new Set(data.flatMap((t) => [t.router, ...t.assignments.map((a) => a.member)]).filter(Boolean))
    const errors = items.filter((i) => i.tone === 'danger')
    const count = (kind) => items.filter((i) => i.evt.kind === kind).length
    const stat = (name, value, detail) =>
      `<div><small>${name}</small><strong>${value}</strong><small>${detail}</small></div>`
    const bars = Array.from({ length: 96 }, () => ({ purple: 0, teal: 0, danger: 0 }))
    for (const v of visible) bars[Math.min(95, Math.floor(pos(v.end) * 0.96))][v.tone]++
    const max = Math.max(1, ...bars.map((v) => v.purple + v.teal + v.danger))
    const hist = bars
      .map(
        (
          bar,
          i,
        ) => `<div title="${clock(time(((i + 0.5) * 100) / 96))} · ${bar.purple + bar.teal + bar.danger} 条">
   <i class="teal" style="height:${(bar.teal * 85) / max}%"></i><i class="purple" style="height:${(bar.purple * 85) / max}%"></i>
   ${bar.danger ? '<i class="redmark"></i>' : ''}</div>`,
      )
      .join('')
    const boundaries = gaps
      .map(
        (g) =>
          `<span class="idle" style="left:${pos(g.from)}%;width:${pos(g.to) - pos(g.from)}%" title="无事件 ${duration(g.to - g.from)}">${duration(g.to - g.from)}</span>`,
      )
      .join('')
    const ticks = Array.from({ length: 9 }, (_, i) => {
      const at = time(i * 12.5)
      const text =
        end - start < 12_000
          ? tick(at)
          : end - start > 86400000
            ? date(at)
            : clock(at).slice(0, end - start < 12 * minute ? 8 : 5)
      return `<span style="left:${i * 12.5}%">${text}</span>`
    }).join('')
    const drawBar = (target, color, top = false) => {
      if (target.end < start || target.start > end) return ''
      const left = Math.min(99.35, pos(target.start))
      const width = Math.max(0, pos(target.end) - left)
      return `<button data-select="${esc(target.id)}" class="stripe ${color} ${top ? 'overall' : ''}" style="left:${left}%;width:${width}%" aria-label="${esc(target.name)}"></button>`
    }
    const row = (obj, level, expandable, open, track, subtitle = '') => {
      const id = esc(obj.id)
      return `<div class="tl-row ${obj.evt ? 'event' : ''}" data-row="${id}"><div class="tree-label" style="--level:${level}">
    ${expandable ? `<button data-expand="${id}" aria-expanded="${open}" aria-label="${open ? '折叠' : '展开'} ${esc(obj.name)}">${open ? '⌄' : '›'}</button>` : '<span class="indent"></span>'}
    ${obj.evt ? `<i class="dot ${obj.tone}"></i>` : obj.t ? icon('bot') : ''}
    <button class="tl-name" data-select="${id}"><b>${esc(obj.name)}</b>${subtitle ? `<small>${esc(subtitle)}</small>` : ''}</button>
    <small>${obj.end === obj.start ? '·' : duration(obj.end - obj.start)}</small></div><div class="track">${track}</div></div>`
    }
    function renderTask(task, depth) {
      const { t, items } = task
      const open = !collapsed.has(t.id)
      const latest = t.kind ? null : t.assignments.at(-1)
      const linked = [t.router, latest?.member].filter(Boolean).join(' → ')
      task.name = t.title
      task.summary = t.latestReport?.summary || t.mandate.scope
      task.task = task
      rows.set(t.id, task)
      const glyphs = items
        .filter((i) => i.tone === 'danger')
        .map((i) => drawBar(i, 'diamond'))
        .join('')
      const title = row(
        task,
        depth,
        true,
        open,
        drawBar(task, 'dark', true) + glyphs,
        linked +
          ' · ' +
          (t.ended
            ? '已结束'
            : t.stage?.action === 'review'
              ? '待验收'
              : t.stage?.action === 'blocked'
                ? '受阻'
                : t.stage?.action === 'failed'
                  ? '失败'
                  : t.attention
                    ? '待回答'
                    : latest?.interrupted
                      ? '已中断'
                      : latest?.state === 'pending'
                        ? '待认领'
                        : '执行中') +
          (t.progress != null ? ' · ' + t.progress + '%' : ''),
      )
      let turns = ''
      for (const [index, a] of t.assignments.entries()) {
        const begin = index
          ? Date.parse(t.assignments[index - 1]?.endedAt || a.startedAt || t.createdAt)
          : task.start
        const until = Date.parse(a.endedAt || '') || task.end
        const events = items.filter((i) =>
          t.kind && !i.evt.payload.assignmentId
            ? false
            : i.evt.payload.assignmentId
              ? i.evt.payload.assignmentId === a.id
              : (!index || i.end >= begin) && (index === t.assignments.length - 1 || i.end < until),
        )
        const round = {
          id: a.id,
          name: '派工 ' + (index + 1) + ' · ' + a.member,
          task,
          start: begin,
          end: until,
          events,
          summary: a.report?.summary || '等待上报',
          assignment: a,
        }
        rows.set(a.id, round)
        const details = expanded.has(a.id)
        for (const i of events) {
          i.parent = a.id
          rows.set(i.id, i)
        }
        let strips = drawBar(round, 'line')
        if (a.startedAt)
          strips += drawBar(
            {
              ...round,
              start: Date.parse(a.startedAt),
              end: Math.min(until, Date.parse(a.report?.at || '') || until),
            },
            'running',
          )
        strips += events.map((i) => drawBar(i, i.tone === 'danger' ? 'diamond' : i.tone)).join('')
        turns += row(round, depth + 1, !!events.length, details, strips, events.length + ' 条事件')
        if (details)
          turns += events
            .map((i) =>
              row(i, depth + 2, false, false, drawBar(i, i.tone === 'danger' ? 'diamond' : i.tone), i.summary),
            )
            .join('')
      }
      if (t.kind)
        for (const i of items.filter((i) => !t.assignments.length || !i.evt.payload.assignmentId)) {
          rows.set(i.id, i)
          turns += row(i, depth + 1, false, false, drawBar(i, i.tone === 'danger' ? 'diamond' : i.tone), i.summary)
        }
      const sub = task.children
        .sort((a, b) => a.start - b.start)
        .map((c) => renderTask(c, depth + 1))
        .join('')
      return title + (open ? turns + sub : '')
    }
    const body = roots.map((r) => renderTask(r, 0)).join('')
    const prev = find('.tl-scroll')?.scrollTop ?? view.top ?? 0
    host.innerHTML = `<div class="tl-summary">
   ${stat('项目跨度', duration(finish - oldest), date(oldest) + ' – ' + clock(finish))}
   ${stat('参与成员', agents.size, roots.length + ' 主任务 · ' + (data.length - roots.length) + ' 子任务')}
   ${stat(
     '派工轮次',
     data.reduce((n, t) => n + t.assignments.length, 0),
     count('report.recorded') + ' 次汇报',
   )}
   ${stat('模型调用', count('trace.llm') || '—', '自报记录')}
   ${stat('工具调用', count('trace.tool') || '—', '自报记录')}
   ${stat('异常', errors.length, errors.length ? '<button data-mode="error">定位首个 ›</button>' : '暂无异常')}
   <div class="tl-actions"><button data-mode="play">▷ 回放</button>
   <div>${[
     [0, '全部'],
     [180, '3h'],
     [60, '1h'],
     [15, '15m'],
   ]
     .map(([v, l]) => `<button data-range="${v}" aria-pressed="${range === v * minute}">${l}</button>`)
     .join('')}</div>
   <button data-mode="all">${collapsed.size ? '全部展开' : '全部折叠'}</button></div>
  </div>
  <div class="tl-ruler"><div class="tl-key"><b>活动分布</b> <button data-mode="fold" ${range ? 'disabled' : ''}>${fold && !range ? '展开空闲' : '折叠空闲'}</button>
  <small><i class="dot purple"></i>汇报 / 模型　<i class="dot teal"></i>操作 / 工具　<i class="dot danger"></i>异常</small></div>
  <div class="histogram">${boundaries}${hist}</div></div>
  <div class="tl-ruler scale"><div>${date(start)} – ${clock(end)}<small>${records.truncated ? '最近 3000 条事件' : '跨度含等待 · 点击查看详情'}</small></div><div class="ticks">${ticks}</div></div>
  <div class="tl-scroll">${body}</div>
  <div class="tl-tip" hidden></div><aside class="inspector" hidden></aside>`
    find('.tl-scroll').scrollTop = prev
    find('.tl-scroll').onscroll = (ev) => {
      view.top = ev.target.scrollTop
    }
    Object.assign(view, { range, focus, fold, expanded, collapsed, selected, pinned, section })
    if (selected && rows.has(selected)) inspect(selected)
    host.dataset.ready = 'true'
  }
  function inspect(id) {
    const item = rows.get(id)
    find('.tl-tip').hidden = true
    if (!item) return
    const t = item.task.t,
      evt = item.evt,
      drawer = find('.inspector')
    selected = id
    Object.assign(view, { selected, pinned, section })
    for (const el of host.querySelectorAll('[data-row]')) el.classList.toggle('picked', el.dataset.row === id)
    const info = [
      `<h3>${esc(item.name)}</h3><p>${esc(item.summary)}</p><small>${esc(evt?.payload.actor || item.assignment?.member || (t.kind ? t.router : t.assignments.at(-1)?.member))} · ${date(item.start)} · ${duration(item.end - item.start)}</small>`,
      `<p>${esc(item.summary)}</p><h3>授权范围</h3><p>${esc(t.mandate.scope)}</p>`,
      `<p>起点　${date(item.start)} · ${clock(item.start)}</p><p>终点　${date(item.end)} · ${clock(item.end)}</p><p>跨度　${duration(item.end - item.start)}</p>`,
      `<p>总工　${esc(t.router || '未指定')}</p><p>执行者　${esc(t.assignments.map((a) => a.member).join(' → '))}</p>
     ${t.parentId ? `<a href="${esc(options.ticket({ id: t.parentId }))}">上级工单 ${esc(t.parentId)}</a>` : ''}
     ${item.task.children.map((c) => `<p><a href="${esc(options.ticket(c.t))}">↳ ${esc(c.t.title)}</a></p>`).join('')}`,
      `<pre>${esc(JSON.stringify(evt || item.assignment || t, null, 2))}</pre>`,
    ]
    drawer.hidden = false
    drawer.innerHTML = `<header><b>${esc(t.title)}</b><button data-mode="pin">${pinned ? '解除固定' : '固定'}</button><button data-mode="close" aria-label="关闭详情">×</button></header>
    <div class="tl-tabs">${panes.map((p, i) => `<button data-section="${i}" aria-pressed="${section === i}">${p}</button>`).join('')}</div>
    <div class="tl-content">${info[section]}${section === 0 ? `<p>${esc(breakdown(item.events || item.items || []))}</p>` : ''}</div>
    <footer><a href="${esc(options.ticket(t))}">打开工单 ↗</a><a href="${esc(options.contact(t.kind ? t.router : t.assignments.at(-1)?.member))}">私聊${t.kind ? '总工' : '执行者'}</a></footer>`
  }
  host.onclick = (ev) => {
    const button = ev.target.closest('button')
    if (!button) {
      if (!pinned && !ev.target.closest('.inspector')) {
        view.selected = selected = null
        find('.inspector')?.setAttribute('hidden', '')
      }
      return
    }
    const d = button.dataset
    if (d.select) {
      section = 0
      inspect(d.select)
      return
    }
    if (d.section !== undefined) {
      section = Number(d.section)
      inspect(selected)
      return
    }
    if (d.expand) {
      const set = rows.get(d.expand)?.t ? collapsed : expanded
      if (set.has(d.expand)) set.delete(d.expand)
      else set.add(d.expand)
    }
    if (d.range !== undefined) {
      range = Number(d.range) * minute
      focus = null
    }
    if (d.mode === 'fold') fold = !fold
    if (d.mode === 'play') return play()
    if (d.mode === 'pin') {
      pinned = !pinned
      inspect(selected)
      return
    }
    if (d.mode === 'close') {
      selected = null
      pinned = false
    }
    if (d.mode === 'all') {
      if (collapsed.size) collapsed.clear()
      else for (const t of data) collapsed.add(t.id)
    }
    if (d.mode === 'error') {
      const err = [...rows.values()].filter((i) => i.tone === 'danger').sort((a, b) => a.end - b.end)[0]
      if (!err) return
      collapsed.clear()
      expanded.add(err.parent)
      selected = err.id
      section = 0
      focus = err.end
      render()
      find('.picked')?.scrollIntoView({ block: 'center', behavior: 'smooth' })
      return
    }
    render()
  }
  host.onpointermove = (ev) => {
    const tip = find('.tl-tip')
    if (!tip) return
    const obj = rows.get(ev.target.closest('[data-select]')?.dataset.select)
    tip.hidden = !obj || ev.pointerType === 'touch'
    if (tip.hidden) return
    const entries = obj.events || obj.items
    tip.textContent =
      obj.name +
      ' · ' +
      clock(obj.start) +
      ' – ' +
      clock(obj.end) +
      '\n' +
      duration(obj.end - obj.start) +
      (entries
        ? ' · ' +
          entries.length +
          ' 条事件 · ' +
          entries.filter((e) => e.tone === 'danger').length +
          ' 次异常' +
          breakdown(entries)
        : '') +
      '\n' +
      obj.summary.slice(0, 95)
    tip.style.left = Math.max(8, Math.min(innerWidth - 300, ev.clientX + 14)) + 'px'
    tip.style.top = Math.max(8, Math.min(innerHeight - tip.offsetHeight - 12, ev.clientY + 16)) + 'px'
  }
  host.onpointerleave = () => find('.tl-tip')?.setAttribute('hidden', '')
  return {
    update(tickets, stream) {
      data = tickets
      records = stream
      if (!playing) render()
      else pending = true
    },
    tick() {
      if (records && !playing && !selected && data.some((t) => !t.ended)) render()
    },
    stop,
  }
}
