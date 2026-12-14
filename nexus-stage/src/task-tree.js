import { checkBadge } from './requirements.js'
import { $, escape as e, handle, icon, message } from '../../web/ui.js'
import './task-tree.css'

const folded = new Set()
const passed = (t) => ['merged', 'approved'].includes(t.ended?.outcome)
export const actions = (t) => `<button class="tw-action" data-operate="${e(t.id)}">操作</button>`
export function evidence(v) {
  if (!v) return ''
  let delta = ''
  if (v.before != null && v.after != null) {
    const gain = (v.before - v.after) * (v.direction === 'lower' ? 1 : -1)
    delta = `<strong class="${gain < 0 ? 'tw-loss' : 'tw-gain'}">${e(v.before)} → ${e(v.after)} ${e(v.unit)} · ${gain === 0 ? '持平' : (gain < 0 ? '退步 ' : '改进 ') + Number(Math.abs(gain).toFixed(3)) + ' ' + e(v.unit)}</strong>`
  }
  return `<div class="tw-report">${delta}${[
    ['具体做法', v.method],
    ['测试结论', v.test],
    ['尚未测试', v.untested],
    ['复核依据', v.evidence],
    ['审查记录', v.run],
    ['对应提交', v.revision],
    ['下一步', v.next],
  ]
    .map(([label, val]) => (val ? `<div><small>${label}</small><span>${e(val)}</span></div>` : ''))
    .join('')}</div>`
}
export function tree({ list, ticketLink, stage, root, owner }) {
  const groups = new Map(),
    ids = new Set(list.map((t) => t.id))
  for (const t of list) {
    const key = ids.has(t.parentId) ? t.parentId : ''
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(t)
  }
  const draw = (parent, depth) => {
    const children = groups.get(parent) || []
    let blocked = false
    return [...children]
      .sort(
        (a, b) =>
          (a.step || Infinity) - (b.step || Infinity) ||
          Number(!!a.ended) - Number(!!b.ended) ||
          Number(b.kind === 'goal') - Number(a.kind === 'goal'),
      )
      .map((t) => {
        const subs = groups.get(t.id) || [],
          done = subs.filter(passed).length
        const a = t.kind ? t.router : t.assignments.at(-1)?.member
        const value = subs.length
          ? Math.round((done * 100) / subs.length)
          : passed(t)
            ? 100
            : (t.progress ?? (t.latestReport?.state === 'ready' ? 100 : null))
        const locked = t.kind === 'milestone' && blocked && !t.ended
        if (t.kind === 'milestone' && !passed(t)) blocked = true
        const label = t.kind === 'goal' ? '总目标' : t.kind === 'milestone' ? '阶段 ' + t.step : '执行单'
        const name = t.kind ? '总工 · ' + a : a
        const hint = t.target
          ? '第' + t.question + '问 · 10 局全清，每局 ≤ ' + t.target + ' 秒/枚'
          : t.attention?.question || t.latestReport?.summary || t.mandate.scope
        return `<div class="tw-branch">
 <div class="tw-line ${t.kind || ''}" style="--depth:${Math.min(depth, 8)}">
 <input aria-label="选择 ${e(t.title)}" type="checkbox" data-check="${e(t.id)}">
 <div class="tw-title">${subs.length ? `<button class="tw-fold" aria-label="展开或收起 ${e(t.title)}" aria-expanded="${!folded.has(t.id)}" data-fold="${e(t.id)}">${icon('chevron')}</button>` : '<i class="tw-leaf"></i>'}
 <a href="${e(ticketLink(t))}" title="${e(t.title)}"><b><em>${label}</em>${e(t.title)}</b><small>${t.ended ? '' : checkBadge(t)}${e(hint)}</small></a></div>
 <span class="tw-owner" title="${e(name)}">${e(name || '未指定')}</span>
 <span class="tw-progress">${value != null ? `<progress max="100" value="${Number(value)}"></progress>${subs.length ? done + '/' + subs.length + ' 通过' : value + '%'}` : subs.length ? '' : '—'}</span>
 <div class="tw-stage">${locked ? '<span class="chip gray">等待前序</span>' : stage(t)}</div>${actions(t)}</div>
 ${subs.length ? `<div class="tw-subs" ${folded.has(t.id) ? 'hidden' : ''}>${draw(t.id, depth + 1)}</div>` : ''}</div>`
      })
      .join('')
  }
  const rows = draw(root || '', 0)
  if (!rows && root) return ''
  return `<div class="task-tree ${root ? 'nested' : ''}">
 <div class="tw-tools">
 <label><input type="checkbox" data-all>全选可见</label><button data-expand>全部展开</button><button data-collapse>全部折叠</button>
 <span class="tw-count"></span>
 <button data-batch="move" disabled>移动</button>${owner ? '<button data-batch="handover" disabled>交接总工</button>' : ''}<button class="danger" data-batch="trash" disabled>删除</button>
 ${root ? '' : '<button data-bin>回收站</button>'}
 </div>${rows || '<p class="sub">暂无工单。点「交给总工」建立首个总目标。</p>'}</div>`
}

export function wireTree({ data, project, call, refresh, choices, routers, dispatchButton, openDispatch }) {
  const dialog = $('dispatch'),
    all = data.tickets
  const find = (id) => all.find((t) => t.id === id)
  const bind = (query, fn) => document.querySelectorAll(query).forEach((el) => handle(el, () => fn(el)))
  function modal(title, body) {
    dialog.innerHTML = `<div class="between"><h2>${e(title)}</h2><button class="ghost" aria-label="关闭" id="closeOp">${icon('close')}</button></div>${body}`
    $('closeOp').onclick = () => dialog.close()
    if (!dialog.open) dialog.showModal()
  }
  function form(title, body, submit, fn) {
    modal(
      title,
      `<form id="twForm">${body}<div hidden class="msg err" id="twError"></div><button class="primary wide">${submit}</button></form>`,
    )
    handle(
      $('twForm'),
      async (ev) => {
        await fn(Object.fromEntries(new FormData(ev.target)))
        dialog.close()
        message('已完成 · ' + title, true)
        await refresh(true)
      },
      (msg) => {
        $('twError').textContent = msg
        $('twError').hidden = false
      },
    )
  }
  function perform(action, ids) {
    const t = find(ids[0])
    const intro = `<p class="sub">${ids.length === 1 ? e(t.title) : '已选择 ' + ids.length + ' 项'} · 包含下级分支</p>`
    const submit = (title, content, button) =>
      form(title, content, button, (b) => call('tasks', { action, ids, ...b }))
    const selectRouter = `<label>负责总工<select name="router" required>${choices(routers(), t.router)}</select></label>`
    const destination = (
      goal,
    ) => `<label>${goal ? '所属总目标' : '移动到'}<select name="parentId" ${goal ? 'required' : ''}>${goal ? '<option value="">选择总目标</option>' : '<option value="">最外层</option>'}
 ${all
   .filter(
     (x) => !x.ended && x.latestReport?.state !== 'ready' && !ids.includes(x.id) && (!goal || x.kind === 'goal'),
   )
   .map(
     (x) =>
       `<option value="${e(x.id)}" ${goal && x.id === t.parentId ? 'selected' : ''}>${e(x.title)} · ${e(x.router)}</option>`,
   )
   .join('')}</select></label>`
    const fields = `<label>标题<input name="title" required maxlength="240" value="${action === 'add' ? '' : e(t.title)}"></label><label>工作范围与验收条件<textarea required rows="5" name="scope" maxlength="12000">${action === 'add' ? '' : e(t.mandate.scope)}</textarea></label>`
    const withdraw = '<p class="msg amber">撤销当前执行者的授权，保留编号和历史。由总工负责，不再发出认领卡。</p>'
    if (action === 'trash')
      return submit(
        '删除所选工单',
        intro + '<p>已开工的任务将停止。回收站可恢复历史记录，不会自动恢复派工。</p>',
        '确认移入回收站',
      )
    if (action === 'edit')
      return submit(
        '编辑工单',
        fields +
          (t.target
            ? `<strong>此项绑定第${t.question}问，每局 ≤ ${t.target} 秒/枚。改标题不改变审核条件。</strong>`
            : '') +
          '<small>修改交付范围后需重新提交验收。原始需求仍会保留。</small>',
        '保存修改',
      )
    if (action === 'move')
      return submit(
        '移动工单',
        intro + destination(false) + '<small>只能移到同一总工负责的进行中任务下。</small>',
        '确认移动',
      )
    if (action === 'handover')
      return submit(
        '交接总工',
        intro +
          selectRouter +
          '<label>交接说明<textarea name="note" required maxlength="2000" placeholder="已验证的方案、未解决的问题和下一步"></textarea></label>',
        '交接整棵任务树',
      )
    const reviewCheck =
      data.reviewMode && !t.judge
        ? '<label class="judgeCheck"><input type="checkbox" name="judge">交付前必须通过本项目的全部审查</label>'
        : ''
    if (action === 'goal')
      return form('转为总目标', intro + withdraw + selectRouter + reviewCheck, '确认交还总工', (b) =>
        call('tasks', { action: 'convert', kind: action, ids, ...b, judge: !!b.judge }),
      )
    const key = crypto.randomUUID()
    const add = action === 'add'
    const guessed = t.title.match(/(\d+(?:\.\d+)?)\s*(?:秒|s)/i)?.[1]
    const threshold =
      data.reviewMode === 'flatbread'
        ? `<div class="row"><label>关联审查<select name="question"><option value="4">第四问</option><option value="3" ${/第三问/.test(t.title) ? 'selected' : ''}>第三问</option></select></label><label>每局每枚上限（秒）<input name="target" type="number" step="any" min="0.01" value="${!add && guessed ? e(guessed) : ''}" placeholder="可选，例如 500" ></label></div><small>填写上限后须有对应题目的十局全清记录，且每局都达标。</small>`
        : ''
    form(
      add ? '添加里程碑' : '转为里程碑',
      (add ? fields : intro + withdraw + destination(true)) +
        threshold +
        '<p class="sub">按添加顺序推进，前一阶段通过后才能在下一阶段派工。</p>',
      add ? '添加到末尾' : '确认转换',
      (b) => {
        if (b.target) {
          b.target = Number(b.target)
          b.question = Number(b.question)
        } else {
          delete b.target
          delete b.question
        }
        return add
          ? call('ticket-create', { kind: 'milestone', requestId: key, parentId: t.id, ...b })
          : call('tasks', { action: 'convert', ids, kind: 'milestone', ...b })
      },
    )
  }
  bind('[data-operate]', (el) => {
    const t = find(el.dataset.operate)
    const op = (key, label, show = true) => (show ? `<button data-op="${key}">${label}</button>` : '')
    modal(
      '工单操作',
      `<p class="prose">${e(t.title)}</p><div class="tw-ops">
 ${op('edit', '编辑标题和范围', !t.ended)}${op('add', '添加里程碑', !t.ended && t.kind === 'goal')}${!t.ended ? dispatchButton(t.id) : ''}
 ${op('move', '移动到其他任务下', !t.kind)}${op('handover', '交接总工', project.owner && !t.parentId && !t.ended)}
 ${op('goal', '转为总目标', !t.kind && !t.ended)}${op('milestone', '转为里程碑', !t.kind && !t.ended)}
 <button class="danger" data-op="trash">删除</button></div><p class="sub">${t.kind ? '总目标与里程碑由总工负责。只有具体执行单会派给执行者。' : '派错了总任务？选「转为总目标」。进度门槛请转为里程碑。'}</p>`,
    )
    dialog
      .querySelectorAll('[data-op]')
      .forEach((button) => (button.onclick = () => perform(button.dataset.op, [t.id])))
    const dispatch = dialog.querySelector('[data-dispatch]')
    if (dispatch)
      dispatch.onclick = () => {
        dialog.close()
        openDispatch(t.id)
      }
  })
  document.querySelectorAll('.task-tree').forEach((tree) => {
    const items = (s) => [...tree.querySelectorAll(s)]
    const visible = () => items('[data-check]').filter((el) => !el.closest('[hidden]'))
    const selected = () => items('[data-check]:checked').map((el) => el.dataset.check)
    function sync() {
      const n = selected().length
      tree.querySelector('.tw-count').textContent = n ? '已选 ' + n + ' 项' : ''
      items('[data-batch]').forEach((b) => (b.disabled = !n))
      const list = visible()
      tree.querySelector('[data-all]').checked = !!list.length && list.every((x) => x.checked)
    }
    tree.onchange = (ev) => {
      if (ev.target.hasAttribute('data-all')) visible().forEach((el) => (el.checked = ev.target.checked))
      sync()
    }
    const fold = (b, hide) => {
      b.setAttribute('aria-expanded', String(!hide))
      b.closest('.tw-line').nextElementSibling.hidden = hide
      folded[hide ? 'add' : 'delete'](b.dataset.fold)
    }
    items('[data-fold]').forEach(
      (b) =>
        (b.onclick = () => {
          fold(b, !folded.has(b.dataset.fold))
          sync()
        }),
    )
    for (const k of ['expand', 'collapse'])
      tree.querySelector('[data-' + k + ']').onclick = () => {
        items('[data-fold]').forEach((b) => fold(b, k === 'collapse'))
        sync()
      }
    items('[data-batch]').forEach((b) => (b.onclick = () => perform(b.dataset.batch, selected())))
  })
  bind('[data-bin]', async () => {
    const { items } = await call('trash')
    const visible = items.filter((x) => !items.some((y) => x.parentId === y.id))
    modal(
      '回收站',
      '<p class="sub">按删除批次恢复历史，已停止的派工不会重启。</p>' +
        (visible
          .map(
            (item) =>
              `<p class="between"><span>${e(item.title)}</span><button data-restore="${e(item.id)}">恢复记录</button></p>`,
          )
          .join('') || '回收站为空') +
        '<p id="restoreError"></p>',
    )
    dialog.querySelectorAll('[data-restore]').forEach((b) =>
      handle(
        b,
        async () => {
          await call('tasks', { action: 'restore', ids: [b.dataset.restore] })
          dialog.close()
          await refresh(true)
        },
        (err) => ($('restoreError').textContent = err),
      ),
    )
  })
}
