import {
  $,
  api,
  brand,
  escape as e,
  avatar,
  icon,
  roles,
  message,
  handle,
  backLink,
  localPath,
  copyButton,
} from './ui.js'
const id = location.pathname.split('/').pop()
const path = '/api/projects/' + id + '/agents'
const desk = '/app/' + id
const params = new URLSearchParams(location.search)
const back = params.get('from') === 'home' ? '/home' : localPath(params.get('from'), desk)
$('brand').innerHTML = brand
$('back').innerHTML = icon('back') + (back === '/home' ? '返回项目列表' : '返回工作台')
backLink($('back'), back)
$('desk').href = desk
$('domain').textContent = location.hostname
const explain = {
  router: '负责总目标、分派执行单、复核交付。',
  worker: '认领执行单、完成工作并提交证据。',
  observer: '查看项目信息和进度。',
}
$('roles').innerHTML = Object.keys(roles)
  .map(
    (r) =>
      `<label><input name="role" type="radio" required value="${r}"><span><b>${roles[r]} · ${r}</b><small>${explain[r]}</small></span></label>`,
  )
  .join('')
let project,
  selected,
  agents = [],
  loading = false,
  requestedRefresh = false,
  lastList = '',
  lastPending = '',
  openedAt,
  approved
const canRestore = (a) => a.status === 'revoked' && project.owner
const canPair = (a) => a.status === 'active' && (project.owner || a.mine)
const alias = (a) =>
  a.deviceProfile || (/^[\p{L}\d_][\p{L}\d._-]{0,47}$/u.test(a.name) ? a.name : 'agent-' + a.id.slice(0, 8))
const codeText = (code) => code.slice(0, 4) + '-' + code.slice(4)
const time = (t) =>
  new Date(t).toLocaleString('zh-CN', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  })
const active = (a) =>
  a.lastSeenAt &&
  (!a.sessionEndedAt || Date.parse(a.lastSeenAt) > Date.parse(a.sessionEndedAt)) &&
  Date.now() - Date.parse(a.lastSeenAt) < 600000
const current = () => agents.find((a) => a.id === selected)
const close = () => {
  message('')
  selected = null
  $('setup').hidden = true
  $('code').value = ''
}
$('closeSetup').onclick = close
function instructions() {
  const a = current()
  if (!a) return
  const name = $('alias').value
  const valid = $('alias').checkValidity()
  $('copyPrompt').disabled = $('copyResume').disabled = !valid
  if (!valid) {
    $('prompt').textContent = '请用汉字、字母或数字开头，可以包含下划线、短横线和点。'
    $('resume').textContent = ''
    return
  }
  const duty = {
    router: '立即查 handoff.reviewQueue 和 needsHelp，验收、解阻、补派后继续巡检。',
    worker: '只接本人执行单，核对派工后 ack，完成自检再报 ready，等待期间继续看消息。',
    observer: '仅核对事实，向当前请求者汇报。禁止站内发言、派工或审批。',
  }
  const origin = location.origin
  const run = 'node /tmp/codex-agent.mjs'
  $('prompt').textContent =
    `请接续「${a.name}」的${roles[a.role]}身份。请直接在当前会话执行以下公开配对命令，无需配置环境变量。
curl -fsS ${origin}/cli/codex-agent.mjs -o /tmp/codex-agent.mjs && ${run} pair --site ${origin} --agent ${a.id} --as ${name} --wait 120
将 8 位配对码告诉我，等待网页确认。超时后用 ${run} connect --as ${name}。先完整阅读 instructions 并按本人角色执行。核对身份、断点、存量工单与收件箱。${duty[a.role]}所有命令均在 -- 正文前加 --as ${name}。`
  $('resume').textContent =
    `curl -fsS ${origin}/cli/codex-agent.mjs -o /tmp/codex-agent.mjs && ${run} connect --as ${name}`
}
$('alias').oninput = instructions
copyButton($('copyPrompt'), $('prompt'))
copyButton($('copyResume'), $('resume'))
function show(a, request) {
  selected = a.id
  lastPending = ''
  openedAt = a.pairedAt
  approved = false
  message('')
  $('setup').hidden = false
  $('identity').textContent = '接续 ' + a.name + ' · ' + roles[a.role]
  $('alias').value = request?.profile || a.requests[0]?.profile || alias(a)
  $('code').value = ''
  $('manualBox').open = false
  instructions()
  renderPending(a)
  $('setup').scrollIntoView({ block: 'start' })
}
async function resolvePair(a, code, cancel = false) {
  const normalized = code.replace(/[-\s]/g, '').toUpperCase()
  if (!/^[A-Z2-9]{8}$/.test(normalized)) throw new Error('请填写 8 位配对码')
  if (
    !cancel &&
    !confirm(`确认终端显示 ${codeText(normalized)}，并接续「${a.name}」？新会话接入成功后，原连接失效。`)
  )
    return
  await api(path + '/' + a.id + '/pair', { code: normalized, cancel })
  if (selected === a.id) {
    approved = !cancel
    $('code').value = ''
    $('manualBox').open = false
  }
  message(cancel ? '配对申请已取消。' : '已确认，请等待子代理接入。若终端已结束等待，复制下方重连命令。', true)
  await refresh()
}
handle($('manual'), () => resolvePair(current(), $('code').value))
function renderPending(a) {
  const key = JSON.stringify([a.requests, a.pairedAt])
  if (key !== lastPending) {
    lastPending = key
    $('requests').innerHTML =
      a.requests
        .map(
          (r, i) => `<div class="pair-row between">
   <div><code>${e(codeText(r.code))}</code><br><small>${e(r.profile)} · ${r.approved ? '已确认，等待接手' : time(r.expiresAt) + ' 前有效'}</small></div>
   <div class="row">${r.approved ? '' : `<button id="approve${i}" class="primary">确认接续</button>`}<button class="ghost" id="cancel${i}">取消</button></div>
  </div>`,
        )
        .join('') || (a.pairedAt && a.pairedAt !== openedAt
          ? '<p class="sub">配对已完成。下次重连可直接使用第 3 步的命令。</p>'
          : '<p class="sub">等待子代理运行配对命令，页面会自动更新。</p>')
    a.requests.forEach((r, i) => {
      if (!r.approved)
        handle($('approve' + i), async () => {
          $('alias').value = r.profile
          instructions()
          await resolvePair(a, r.code)
        })
      handle($('cancel' + i), () => resolvePair(a, r.code, true))
    })
  }
  const joined = !a.requests.some((r) => r.approved) && a.pairedAt && a.pairedAt !== openedAt
  if (joined && approved) {
    message('')
    approved = false
  }
  if (joined && a.deviceProfile && $('alias').value !== a.deviceProfile && document.activeElement !== $('alias')) {
    $('alias').value = a.deviceProfile
    instructions()
  }
  $('verify').textContent = joined
    ? '已接续 · ' + a.name + ' 于 ' + time(a.pairedAt) + ' 连接成功，原工单和消息保留。'
    : a.requests.some((r) => r.approved)
      ? '已确认，等待终端接手。若等待超时，请运行下方命令。'
      : approved
        ? '配对请求已结束，请刷新连接状态或重新运行配对指令。'
        : '在同一台电脑重启会话时，可直接用以下命令恢复。'
  $('verify').className = joined ? 'msg green' : 'sub'
}
async function refresh() {
  if (!project) return
  if (loading) {
    requestedRefresh = true
    return
  }
  loading = true
  try {
    agents = (await api(path + '?view=pair')).agents
    const router = agents.find((a) => a.status === 'active' && a.role === 'router')
    $('suggest').textContent = router
      ? '只为新成员创建身份。已有成员请直接接续。'
      : '先接入一位总工，再添加执行者。'
    if (!$('create').elements.role.value) $('create').elements.role.value = router ? 'worker' : 'router'
    $('generate').disabled = false
    $('count').textContent = agents.filter((a) => a.status === 'active').length
    const a = current()
    if (a && canPair(a)) renderPending(a)
    else if (selected) close()
    const html =
      agents
        .map(
          (a, i) => `<div class="person"><div class="between">
   <div class="row identity">${avatar(a.name, true)}<div><b>${e(a.name)}</b><br><small>${roles[a.role]} · ${a.status === 'revoked' ? '已停用' : active(a) ? '最近活跃' : a.sessionEndedAt ? '会话结束' : a.lastSeenAt ? '上次访问 ' + time(a.lastSeenAt) : '等待首次接入'}</small></div></div>
   ${canPair(a) ? `<div class="row"><button class="ghost" id="revoke${i}">停用</button><button class="${a.requests.length ? 'primary' : ''}" id="guide${i}">${a.requests.length ? (a.requests.every((r) => r.approved) ? '等待接手' : '待确认 ' + a.requests.filter((r) => !r.approved).length) : '接续'}</button></div>` : a.status === 'active' ? '<small>由创建者接续</small>' : canRestore(a) ? `<button class="ghost" id="restore${i}">恢复并配对</button>` : '<small>由项目负责人恢复</small>'}
   </div></div>`,
        )
        .join('') || '<p class="sub">还没有 AI 成员，请在下方创建。</p>'
    if (html === lastList) return
    lastList = html
    $('agents').innerHTML = html
    agents.forEach((a, i) => {
      if (canRestore(a)) {
        handle($('restore' + i), async () => {
          if (!confirm('恢复「' + a.name + '」的原角色、工单和消息？旧登录仍然失效，需要重新配对。')) return
          await api(path + '/' + a.id + '/restore', {})
          await refresh()
          const member = agents.find((x) => x.id === a.id)
          if (member && canPair(member)) show(member)
        })
      }
      if (!canPair(a)) return
      $('guide' + i).onclick = () => show(agents.find((x) => x.id === a.id))
      handle($('revoke' + i), async () => {
        if (!confirm('停用「' + a.name + '」？所有连接和待配对申请都会失效，仅项目负责人可恢复。换会话请点「接续」。')) return
        await api(path + '/' + a.id + '/revoke', {})
        await refresh()
        message('已停用「' + a.name + '」，原工单保留。需要接续时，由项目负责人恢复并配对。', true)
      })
    })
  } finally {
    loading = false
    if (requestedRefresh) {
      requestedRefresh = false
      await refresh()
    }
  }
}
handle($('create'), async () => {
  const r = await api(path, { name: $('name').value.trim(), role: $('create').elements.role.value, pair: true })
  $('name').value = ''
  $('create').elements.role.value = ''
  await refresh()
  const a = agents.find((a) => a.id === r.agentId)
  if (a) show(a)
})
async function init() {
  const me = await api('/api/me')
  project = me.projects.find((p) => p.id === id)
  if (!project) throw new Error('你没有这个项目的访问权限，请联系负责人。')
  $('project').textContent = project.name
  await refresh()
  const a = agents.find((x) => x.id === params.get('agent'))
  if (a && canPair(a)) show(a)
}
handle($('refresh'), refresh)
init().catch((err) => message(err.message))
setInterval(() => {
  if (!document.hidden) refresh().catch((err) => message(err.message))
}, 3500)
