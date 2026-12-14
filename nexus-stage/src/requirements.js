import { $, escape as e, handle, icon, message } from '../../web/ui.js'
import './requirements.css'

const states = {
  pending: '待核对',
  stale: '需重查',
  passed: '自查通过',
  fix: '自行返工',
  conflict: '原单冲突',
  archived: '历史核对',
}
const decision = { pass: '已核对', fix: '自行返工', conflict: '原单冲突' }
export function checkBadge(t) {
  const state = t.check?.state
  if (!states[state]) return ''
  return `<span class="req-pill req-${state}">${states[state]}</span>`
}
const ruleText = (r) =>
  `<p class="req-text">${e(r.text)}</p>${r.note ? `<div class="req-subnote"><b>总工补注 · ${e(r.note.by)}</b>　${e(r.note.text)}</div>` : ''}`

export function checkCard(t, rules, url, stamp) {
  const status = t.check
  if (!status || status.state === 'none') return ''
  const items = t.ended
    ? Object.entries(status.results).map(([id, v]) => ({ id, text: v.requirement }))
    : rules.items
  const help = {
    conflict: t.kind ? '请人类在下方回复总工或修订目标。' : '请总工或人类澄清原单，再由执行者重新核对。',
    fix: '执行者将先修正实现，再重新核对。',
    stale: '项目要求、工单或负责人有变化，需重新核对后提交。',
    passed: '已记录逐项依据。验收时请对照实际交付物复核。',
    pending: '由本单负责人逐条核对，全部符合后才能提交。',
    archived: '以下保留结单时的核对记录。',
  }
  return `<section class="card req-check"><div class="between"><h2>核对是否遵守用户要求</h2>${checkBadge(t)}</div>
    <p class="sub">${help[status.state]} <a class="inline" href="${e(url)}">项目要求 v${status.version} ${icon('chevron')}</a></p>
    ${items
      .map((r) => {
        const v = status.results[r.id]
        return `<article class="req-evidence"><b>${e(r.id)} · ${v ? decision[v.decision] : '待核对'}</b>
        ${ruleText(r)}
        ${v ? `<div class="req-proof"><small>${e(v.by)} · ${stamp(v.at)}</small><p>${e(v.note)}</p></div>` : ''}
        </article>`
      })
      .join('')}
  </section>`
}
export function requirementsPane({ data, heading, link, params, ticketLink, stamp }) {
  const rules = data.requirements
  const open = data.tickets.filter((t) => !t.ended && t.check?.state !== 'none')
  const filters = {
    all: '全部未结',
    conflict: '原单冲突',
    fix: '自行返工',
    stale: '需重查',
    pending: '待核对',
    passed: '自查通过',
  }
  const active = Object.hasOwn(filters, params.get('filter')) ? params.get('filter') : 'all'
  const group = (k) => open.filter((t) => k === 'all' || t.check.state === k)
  const rows = group(active).sort(
    (a, b) => Object.keys(filters).indexOf(a.check.state) - Object.keys(filters).indexOf(b.check.state),
  )
  return (
    heading(
      '对所有未结工单生效。执行者交单、总工提交阶段和总目标前，都要逐条核对。',
      `<button class="primary" data-rule-add>${icon('plus')}添加要求</button>`,
    ) +
    `<div class="stack">
  <section class="card req-set">
   <div class="between"><h2>强制要求 <small>v${rules.version}</small></h2><span class="req-pill req-passed">${rules.items.length} 条生效</span></div>
   ${
     rules.items
       .map(
         (r) => `<article class="req-rule">
      <div class="between">
        <div class="row"><b>${e(r.id)}</b><span class="req-pill req-${r.source}">${r.source === 'human' ? '人类原文' : '总工要求'}</span><small>${e(r.by)} · ${stamp(r.at)}</small></div>
        <div class="row"><button data-rule-edit="${e(r.id)}">编辑</button><button class="danger" data-rule-delete="${e(r.id)}">删除</button></div>
      </div>
      ${ruleText(r)}
    </article>`,
       )
       .join('') || '<p class="sub">还没有强制要求。添加后，成员需要在交付前记录逐条依据。</p>'
   }
    <p class="req-info">${icon('review')} 人类原文由人类管理。总工可补注，不能覆盖或删除原文。每次修改都会要求未结工单重新核对。</p>
  </section>
  ${
    rules.items.length
      ? `<section class="card req-queue">
    <div class="between"><h2>工单自查</h2><small>优先显示冲突与返工</small></div>
    <div class="tabs">${Object.entries(filters)
      .map(
        ([k, v]) =>
          `<a href="${link('requirements')}&filter=${k}" class="${active === k ? 'active' : ''}">${v} ${group(k).length}</a>`,
      )
      .join('')}</div>
    ${
      rows
        .map((t) => {
          const issue = Object.values(t.check.results).find((x) => x.decision === t.check.state)
          const assignee = t.kind ? t.router : t.assignments.at(-1)?.member
          return `<a class="req-row" href="${e(ticketLink(t))}">${checkBadge(t)}<div><b>${e(t.title)}</b><small>${e(issue?.note || (t.kind ? '总工' : '执行者') + ' · ' + (assignee || '未派工'))}</small></div><small>${t.check.state === 'conflict' ? (t.kind || !t.router ? '人类处理' : '总工处理') : ''}</small>${icon('chevron')}</a>`
        })
        .join('') || '<p class="sub">没有符合条件的工单。</p>'
    }
  </section>`
      : ''
  }
 </div>`
  )
}

export function wireRequirements({ data, call, refresh }) {
  const rules = data.requirements
  const dialog = $('dispatch')
  for (const button of document.querySelectorAll('[data-rule-edit],[data-rule-add]'))
    button.onclick = () => {
      const r = rules.items.find((x) => x.id === button.dataset.ruleEdit)
      dialog.innerHTML = `<form id="editRequirement">
    <div class="between"><h2>${r ? '编辑 ' + e(r.id) : '添加项目要求'}</h2>
    <button id="closeRequirement" type="button" aria-label="关闭">${icon('close')}</button></div>
    <label>必须遵守的要求<textarea required rows="6" name="text" maxlength="2000" placeholder="写明禁止的做法、适用范围和核对依据">${e(r?.text || '')}</textarea></label>
    <p class="sub">保存后会通知全部在用 AI，未结单须按新版本重新核对。${r?.note ? '修改原文后旧补注将失效。' : ''}</p>
    <p class="msg err" id="reqError" hidden role="alert"></p>
    <button class="primary wide">保存并通知成员</button>
   </form>`
      $('closeRequirement').onclick = () => dialog.close()
      handle(
        $('editRequirement'),
        async (ev) => {
          await call('requirements', {
            action: r ? 'edit' : 'add',
            version: rules.version,
            id: r?.id,
            text: new FormData(ev.target).get('text'),
          })
          dialog.close()
          await refresh(true)
          message('要求已生效，已通知成员重新核对。', true)
        },
        (error) => {
          $('reqError').hidden = false
          $('reqError').textContent = error
        },
      )
      dialog.showModal()
      dialog.querySelector('textarea').focus()
    }
  for (const button of document.querySelectorAll('[data-rule-delete]'))
    handle(button, async () => {
      if (!confirm('删除 ' + button.dataset.ruleDelete + '？此条将不再限制交付，其他要求需重新核对。')) return
      await call('requirements', { action: 'delete', version: rules.version, id: button.dataset.ruleDelete })
      await refresh(true)
    })
}
