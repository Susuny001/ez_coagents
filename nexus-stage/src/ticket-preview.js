import { escape as e } from '../../web/ui.js'

// Only the first full snapshot registers the regular workspace and its pollers.
// The preview owns its own DOM, so a late list response cannot repaint the desk.
export async function firstSnapshot(initial, { app, name, ticket, read }) {
  let preview
  const show = () => (preview ??= mount(app, name, ticket, read))
  const timer = setTimeout(show, 1500)
  const snapshot = await initial
  clearTimeout(timer)
  if (!snapshot) {
    show().failed()
    return null
  }
  if (preview) await preview.ready()
  return snapshot
}

function mount(app, name, ticket, read) {
  app.innerHTML = `<section class="wrap" style="overflow-wrap:anywhere">
    <div class="between"><a class="inline" href="/home">返回项目列表</a><button data-full hidden>重新加载工作台</button></div>
    <h1>${e(name)}</h1>
    <p role="status">正在加载完整工作台，先提供只读工单。</p>
    <section class="card" data-body></section>
  </section>`
  const status = app.querySelector('[role=status]')
  const full = app.querySelector('[data-full]')
  const body = app.querySelector('[data-body]')
  let page = 0
  let engaged = false

  async function load(id) {
    body.innerHTML = '<p class="sub">正在读取工单…</p>'
    try {
      const res = await read(new URLSearchParams(id ? { ticket: id } : { page: String(page) }))
      if (id) {
        const t = res.ticket
        if (t?.id !== id) throw new Error('工单读取失败')
        body.innerHTML = `<button data-page="${page}">返回工单目录</button>
          <p class="sub">${e(t.id)} · 只读</p><h2>${e(t.title)}</h2>
          <p style="white-space:pre-wrap">${e(t.scope)}</p><h3>最新报告</h3>
          <p style="white-space:pre-wrap">${e(t.summary ?? '尚无报告')}</p>
          <small>${e(t.reportAt)} ${t.outcome ? '· ' + e(t.outcome) : ''}</small>`
        return
      }
      const rows = res.tickets
      if (!Array.isArray(rows)) throw new Error('目录读取失败')
      body.innerHTML = `<h2>工单目录 · 只读</h2>
        <div style="display:grid;gap:8px;margin:16px 0">${rows.map(t =>
          `<button data-ticket="${e(t.id)}" style="height:auto;text-align:left;white-space:normal">
            ${e(t.title)} <small class="sub">${e(t.id)}</small></button>`).join('') ||
          (page ? '本页暂无工单' : '当前项目暂无工单')}</div>
        <div class="between"><button data-page="${page - 1}" ${page ? '' : 'disabled'}>上一页</button>
          第 ${page + 1} 页<button data-page="${page + 1}" ${res.more ? '' : 'disabled'}>下一页</button></div>`
    } catch (err) {
      body.innerHTML = `<p role="alert">${e(err.message)}</p>
        <button data-page="${page}">重新读取目录</button>`
    }
  }
  body.onclick = (event) => {
    const b = event.target.closest('button')
    if (!b || b.disabled) return
    engaged = true
    if (b.dataset.page !== undefined) page = Number(b.dataset.page)
    load(b.dataset.ticket)
  }
  load(ticket)
  return {
    failed() {
      status.textContent = '完整工作台暂时无法打开，可在这里查看只读工单。'
      full.hidden = false
      full.onclick = () => location.reload()
    },
    ready() {
      if (!engaged) return
      status.textContent = '完整工作台已就绪。你可以继续查看当前工单。'
      full.hidden = false
      full.textContent = '进入完整工作台'
      return new Promise(resolve => { full.onclick = resolve })
    },
  }
}
