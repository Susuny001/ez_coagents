export const $ = (id) => document.getElementById(id)
export const escape = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (c) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
      })[c],
  )
const paths = {
  menu: 'M3 5h18M3 12h18M3 19h18',
  grid: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
  list: 'M9 5h12M9 12h12M9 19h12M2 5l1 1 2-2M2 12l1 1 2-2M2 19l1 1 2-2',
  people:
    'M15 21v-2a5 5 0 0 0-5-5H7a5 5 0 0 0-5 5v2M12 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0M16 4a3.5 3.5 0 0 1 0 7M17 14q5 1 5 7',
  bot: 'M12 7V3H9M3 9q0-2 2-2h14q2 0 2 2v9q0 2-2 2H5q-2 0-2-2zM8 12v3M16 12v3M1 12v3M23 12v3',
  git: 'M6 5a2 2 0 1 1 0 .1M6 7v10M6 19a2 2 0 1 1 0 .1M18 5a2 2 0 1 1 0 .1M18 7q0 10-10 10',
  arrow: 'M5 12h14m-6-6 6 6-6 6',
  back: 'M20 12H4m6-6-6 6 6 6',
  chevron: 'm9 6 6 6-6 6',
  plus: 'M12 5v14M5 12h14',
  close: 'm6 6 12 12M18 6 6 18',
  check: 'm4 12 5 5L20 6',
  chat: 'M5 4h14q2 0 2 2v10q0 2-2 2h-9l-6 4v-4q-1 0-1-2V6q0-2 2-2zM8 9h8M8 13h5',
  flow: 'M9 2h6v6H9zM2 16h6v6H2zM16 16h6v6h-6zM12 8v4M5 16v-4h14v4',
  clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M12 7v5l3 2',
  folder: 'M3 5h7l2 2h9v12H3zM3 10h18',
  play: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M10 8l6 4-6 4z',
  done: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M8 12l3 3 5-6',
  review: 'M4 4h16v16H4zM8 12l3 3 5-6',
  copy: 'M8 8h12v13H8zM4 16V3h12',
  help: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M9 9a3 3 0 1 1 5 2l-2 2v1M12 17v.1',
  logout: 'M11 4H4v16h7M9 12h12m-4-4 4 4-4 4',
  refresh: 'M20 5v6h-6M4 19v-6h6M5 9a8 8 0 0 1 15 2M4 13a8 8 0 0 0 15 2',
}
export const icon = (name) =>
  `<svg aria-hidden="true" class="icon" viewBox="0 0 24 24"><path d="${paths[name]}"/></svg>`
export const brand = `<a class="brand" href="/home"><svg viewBox="0 0 36 36" width="32" height="32" aria-hidden="true"><rect width="36" height="36" rx="10" fill="#5449e8"/><path d="m7 22 11-6 11 6-11 7z" fill="#b6fecc"/><path d="m7 14 11-7 11 7-11 6z" fill="white"/></svg>Superagent</a>`
export const avatar = (name, bot = false) =>
  `<span class="avatar tone${(name.codePointAt(0) || 0) % 5}">${bot ? icon('bot') : escape(Array.from(name)[0])}</span>`
export const roles = { router: '总工', worker: '执行者', observer: '观察员' }
export function localPath(path, fallback = '/home') {
  try {
    const url = new URL(path, location.origin)
    if (url.origin === location.origin && /^\/(home|admin|(?:app|join|agent)\/[\w-]+)$/.test(url.pathname))
      return url.pathname + url.search + url.hash
  } catch {}
  return fallback
}
export const login = () =>
  location.replace('/login?next=' + encodeURIComponent(location.pathname + location.search + location.hash))
export async function api(path, body, options = {}) {
  // Never replay writes. Bound read latency, including the response body.
  const timeout = body === undefined ? AbortSignal.timeout(15000) : undefined
  const response = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', ...options.headers },
    keepalive: options.keepalive,
    signal: timeout,
  }).catch(() => {
    throw Object.assign(new Error(timeout?.aborted ? '读取超时，请重试' : '网络连接中断，请检查网络后重试'), { transient: true })
  })
  if (response.status === 401 && !options.public) login()
  if (response.status === 304) return null
  const data = await response.json().catch(() => null)
  if (!response.ok || !data || data.ok === false)
    throw Object.assign(new Error(response.status >= 500 ? '服务暂时不可用，请稍后重试' : data?.error || '请求失败，请重试'),
      { transient: response.status >= 500 || (response.ok && !data) })
  options.onTag?.(response.headers.get('etag'))
  return data
}
export function message(text, success = false) {
  const el = $('msg')
  el.textContent = text
  el.hidden = !text
  el.className = 'msg ' + (success ? 'ok' : 'err')
}
export function handle(el, fn, error = message) {
  el.addEventListener(el.tagName === 'FORM' ? 'submit' : 'click', async (event) => {
    event.preventDefault()
    const button = event.submitter || el
    if (button.disabled) return
    button.disabled = true
    try {
      await fn(event)
    } catch (e) {
      error(e.message)
    } finally {
      button.disabled = false
    }
  })
}
export function copyButton(button, source) {
  handle(button, async () => {
    const value = source.value ?? source.textContent
    try {
      await navigator.clipboard.writeText(value)
    } catch {
      if (!(source instanceof Node)) {
        // Credentials stay out of the DOM until the user explicitly requests a copy.
        const field = document.createElement('textarea')
        field.readOnly = true
        field.value = value
        field.style.position = 'fixed'
        field.style.opacity = '0'
        document.body.append(field)
        field.select()
        try {
          if (!document.execCommand('copy')) window.prompt('自动复制失败，请手动复制令牌', value)
        } finally {
          field.remove()
        }
        return
      }
      const range = document.createRange()
      range.selectNodeContents(source)
      window.getSelection().removeAllRanges()
      window.getSelection().addRange(range)
      if (!document.execCommand('copy')) throw new Error('已选中内容，请手动复制')
    }
    const label = button.textContent
    button.textContent = '已复制'
    setTimeout(() => {
      button.textContent = label
    }, 1600)
  })
}
export function backLink(link, fallback) {
  link.href = fallback
  link.addEventListener('click', (event) => {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button !== 0) return
    if (document.referrer === link.href && history.length > 1) {
      event.preventDefault()
      history.back()
    }
  })
}
