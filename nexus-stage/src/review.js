import { $, escape as e, handle, message, icon } from '../../web/ui.js'
import './review.css'

const states = {
  manual: '待人工审查',
  queued: '排队中',
  running: '审查中',
  passed: '通过',
  failed: '未通过',
  error: '评测端异常',
}
const badge = (status) => `<span class="rv-status rv-${status}">${states[status] || '待确认'}</span>`
const optionsLink = 'https://github.com/Susuny001/ez_coagents/blob/main/docs/judge.md'
let sequence = 0

function checkView(check, owner, active) {
  const rows = check.results
  const total = Array.isArray(rows) ? rows.filter((r) => r.pass).length : 0
  const detail = Array.isArray(rows)
    ? `<b>${total}/10 局通过</b><div class="rounds">${rows.map((r) => `<div class="${r.pass ? 'green' : 'amber'}"><b>第 ${r.round} 局 · ${r.pass ? '通过' : '未通过'}</b><p>${r.eaten}/${r.total} 枚</p>${r.mean.toFixed(3)} 秒/枚</div>`).join('')}</div>`
    : ''
  return `<section class="rv-check"><div class="between"><h3>${e(check.title)}</h3>${badge(check.status)}</div>
  <p class="sub">${check.question ? `固定 10 局 · 全部取食 · 每枚 &lt; ${Number(check.threshold)} 秒` : rows?.by ? '审查人 · ' + e(rows.by) : '由项目负责人核对'}</p>
  ${detail}
  ${check.status === 'manual' && owner && active ? `<div class="rv-tools"><button data-pass="${e(check.id)}">通过</button><button data-reject="${e(check.id)}">退回</button></div>` : ''}
 </section>`
}

function runView(job, config, project, stamp, primary) {
  const active = job.generation === config.generation
  const tested = job.status === 'passed' && active && !job.delivered_at
  const available = tested && job.goalApproved
  const count = job.checks.filter((c) => c.status === 'passed').length
  return `<section class="card rv-run">
  <div class="between"><h2>${primary ? '最近送审' : '历史版本'} · ${count}/${job.checks.length} 项通过</h2>
   ${job.delivered_at ? '<b class="rv-status rv-passed">已交付</b>' : !active ? '<b>规则已更新</b>' : badge(job.status)}</div>
  <p class="sub">${e(job.author)} · ${stamp(job.created_at)} · 规则 v${job.generation}${job.tickets.length ? ' · ' + job.tickets.map(e).join('、') : ''}</p>
  <code>${e(job.revision)}</code>
  <p class="sub">结果通知 · ${(job.recipients || []).map((m) => e(m.name) + (m.read ? '（已读）' : '（未读）')).join('、') || '尚未发送'}${!job.recipients?.some((m) => m.role === 'worker') && active ? ' · 执行者可用 review 加完整 SHA 和工单号订阅' : ''}</p>
  <div class="rv-checks">${job.checks.map((c) => checkView(c, project.owner, active)).join('')}</div>
  <footer class="between">${
    job.delivered_at
      ? `<p>${e(job.delivered_by)} 已登记交付 · ${stamp(job.delivered_at)}</p>`
      : `<small>${!active ? '请按新规则重新送审' : available ? '全部通过，可登记这个版本。' : tested ? '测试通过，待总工关联该版本、逐条核对并通过人类终验。' : job.status === 'failed' ? '请修改后送审新版本。' : '所有检查通过后可登记交付。'}</small>
    ${active && job.checks.some((c) => c.status === 'error') ? `<button data-retry-check="${e(job.revision)}">重试异常项</button>` : ''}
    ${project.owner ? `<button class="primary" data-deliver="${e(job.id)}" ${available ? '' : 'disabled'}>登记最终交付</button>` : ''}`
  }
  </footer>
 </section>`
}

function settings(config, owner) {
  const auto = config?.mode === 'flatbread'
  if (!owner) return ''
  return `<details class="card rv-settings" ${!config ? 'open' : ''}><summary>${config ? '管理审查规则' : '设置本项目的交付要求'}</summary>
  <form id="enableJudge">
  ${
    auto
      ? `<div class="rv-fields">${config.checks.map((c) => `<label>${e(c.title)} · 每枚上限（秒）<input type="number" min="0.01" max="100000" step="any" name="q${c.question}" required value="${Number(c.threshold)}"></label>`).join('')}</div>
   <label class="judgeCheck"><input name="autoPush" type="checkbox" ${config.auto_push ? 'checked' : ''}>收到已绑定仓库的分支推送时自动送审</label>
   <label class="judgeCheck"><input name="githubRunner" type="checkbox" ${config.github_runner ? 'checked' : ''}>允许 ez_coagents 主分支的 GitHub Actions 定时领取，约每 10 分钟检查一次</label>
   <p class="sub">每问使用各自的十个固定种子。重置密钥不会更换种子。<a class="inline" href="${optionsLink}" target="_blank" rel="noopener noreferrer">评测端安装说明 ↗</a></p>`
      : `<label>人工审查清单 · 每行一项<textarea maxlength="2265" name="items" required rows="4" placeholder="核对回归测试记录&#10;复核发布说明">${e(config?.checks.map((c) => c.title).join('\n') || '')}</textarea></label>`
  }
  <p class="sub">规则变更只对本项目生效，已有记录保留，新交付需要按新规则送审。</p>
  <div class="rv-tools"><button class="primary">保存规则</button>${auto ? `<button value="rotate">${config.connected ? '重置' : '生成'}评测端密钥</button>` : ''}</div>
  </form></details>
  <div class="card" id="judgeKey" hidden><p>密钥仅显示一次，请在评测机保存为 JUDGE_TOKEN，勿提供给参评程序。</p><pre id="key"></pre><button type="button" id="savedKey">已保存密钥，隐藏</button></div>`
}

function scoreCards(scores, stamp) {
  const fmt = (v) => Number(v).toFixed(2)
  const ref = (r) =>
    r
      ? `<span title="${e(r.revision)}">${fmt(r.mean)} 秒/枚 · <code>${e(r.revision.slice(0, 9))}</code></span>`
      : '暂无全清版本'
  return `<section class="card"><h2>十局成绩对比</h2><p class="sub">仅比较当前规则下十局全清的版本。数值越小越快，是否通过按每局判定。</p><div class="rv-fields">${[
    3, 4,
  ]
    .map((n) => {
      const list = scores.filter((r) => Number(r.question) === n)
      const [r, prev] = list
      let delta = '暂无可比的上一版'
      if (r?.complete === 10 && prev?.complete === 10) {
        const improvement = prev.mean - r.mean
        delta = `<b class="${improvement < 0 ? 'tw-loss' : 'tw-gain'}">${improvement === 0 ? '与上一版持平' : (improvement < 0 ? '比上一版慢 ' : '比上一版快 ') + fmt(Math.abs(improvement)) + ' 秒/枚'}</b>`
      }
      return `<div class="rv-rule rv-score"><b>第${n === 3 ? '三' : '四'}问 · ${r ? stamp(r.finished_at) : '等待测试'}</b>
 ${r ? `<span>最近完成　${r.complete === 10 ? ref(r) : '未全清，不计算提速'}</span><span>达标 ${r.passed}/10 局 · ${delta}</span>` : ''}
 <span>24 小时最佳　${ref(list.find((r) => r.today))}</span><span>历史最佳　${ref(list.find((r) => r.best))}</span></div>`
    })
    .join('')}</div></section>`
}
export async function reviewPane({ project, call, data, params, stamp }, poll = false) {
  const pane = $('judgePane')
  if (!pane || (poll && (pane.dataset.saving || pane.dataset.loading))) return
  const run = ++sequence
  pane.dataset.loading = String(run)
  const { config, jobs, scores = [], index = [] } = await call('judge').finally(() => {
    if (pane.dataset.loading === String(run)) delete pane.dataset.loading
  })
  if (run !== sequence || !pane.isConnected) return
  const auto = config?.mode === 'flatbread'
  const connection = (name, seen, minutes) => {
    const live = seen && Date.now() - Date.parse(seen) < minutes * 60000
    return `<span class="${live ? 'green' : 'amber'}">${name} · ${!seen ? '尚未连接' : (live ? '最近连接 ' : '连接超时，上次 ') + stamp(seen)}</span>`
  }
  const presence =
    [
      config?.github_runner && connection('GitHub Actions', config.github_seen, 90),
      config?.connected && connection('独立评测机', config.last_seen, 60),
    ]
      .filter(Boolean)
      .join('　') || '<span class="amber">未启用评测端，请在「管理审查规则」中启用。</span>'
  const count = (status) => index.filter((c) => c.status === status).length
  const plans = data.schedules.filter((s) => s.enabled && s.question)
  const health = `<div class="rv-health">
    <div class="between"><b>自动审查 · ${config?.auto_push ? '推送后送审' : '手动送审'}</b>
     <a class="inline" href="?tab=tickets&filter=cycle">循环工单 ${icon('chevron')}</a></div>
    <div class="rv-counts">${[
      ['已测', count('passed') + count('failed')],
      ['排队', count('queued')],
      ['运行中', count('running')],
      ['异常', count('error')],
    ]
      .map(([title, n]) => `<span>${title} <b>${n}</b></span>`)
      .join('')}</div>
    <div>${presence}
    ${config?.github_runner ? '<a class="inline" href="https://github.com/Susuny001/ez_coagents/actions/workflows/flatbread-judge.yml" target="_blank" rel="noopener noreferrer">查看自动运行 ↗</a>' : ''}</div>
    ${plans.length ? plans.map((p) => `<div class="between"><span>第${p.question}问 · 每 ${p.hours} 小时查漏 · ${e(p.router)}</span><small>${!p.available ? '总工不可用' : data.settings.paused ? '已暂停' : '下次 ' + stamp(p.next_at)}</small></div>`).join('') : '<small>未启用漏审提醒。可在循环工单设置负责总工和周期。</small>'}
    </div>`
  const fingerprint = JSON.stringify([
    config?.generation,
    config?.connected,
    config?.auto_push,
    config?.github_runner,
  ])
  const current = jobs.filter((j) => j.generation === config?.generation)
  const latest = current[0]
  const prior = jobs.filter((j) => j !== latest)
  const results =
    (config?.requirementsVersion
      ? `<section class="card"><b>登记前须通过人类终验</b><p class="sub">请总工先将该版本关联总目标，按最新 <a class="inline" href="?tab=requirements">补充要求 v${config.requirementsVersion}</a> 逐项核对后带审查 ID 提交。已通过的测试仍可查看。</p></section>`
      : '') +
    (auto ? scoreCards(scores, stamp) : '') +
    (latest
      ? runView(latest, config, project, stamp, true)
      : config
        ? '<section class="card empty"><h3>还没有当前规则的审查结果</h3><p>提交一个代码版本，所有检查会在这里显示。</p></section>'
        : '') +
    prior
      .map(
        (j) =>
          `<details class="card rv-history" data-history="${e(j.id)}"><summary>${e(j.revision.slice(0, 10))} · ${stamp(j.created_at)} · ${j.delivered_at ? '已交付' : states[j.status]} · v${j.generation}</summary>${runView(j, config, project, stamp, false)}</details>`,
      )
      .join('')
  const previous = pane.dataset.config
  const update = poll && $('jobResults') && fingerprint === previous
  if (!update) {
    if (
      poll &&
      previous &&
      pane.querySelector('form:focus-within,details.rv-settings[open],#judgeKey:not([hidden])')
    )
      return
    const open = data.tickets.filter((t) => !t.ended)
    pane.dataset.config = fingerprint
    pane.innerHTML = `<section class="card rv-intro">
    <div class="between"><h2>${e(project.name)}</h2><small>${config ? '规则 v' + config.generation : '尚未配置'}</small></div>
    ${
      auto
        ? `<p>Susuny001/Unknown_Project · 送审后自动检查第三问和第四问，两项必须全部通过。</p>
     <div class="rv-fields">${config.checks.map((c) => `<div class="rv-rule"><b>${e(c.title)}</b><span>固定 10 局 · 每枚 &lt; ${Number(c.threshold)} 秒</span></div>`).join('')}</div>
     <div id="judgePresence"></div>`
        : config
          ? `<p>由项目负责人逐项确认，所有检查通过后再交付。</p><ol>${config.checks.map((c) => `<li>${e(c.title)}</li>`).join('')}</ol>`
          : '<p>请由项目负责人为这个项目单独设置审查清单。日常工单仍可正常验收。</p>'
    }
    ${
      config
        ? `<form id="submitJob"><div class="rv-form">
     <label>提交 SHA<input name="revision" required pattern="[a-f0-9]{40}" placeholder="40 位 Git 提交号"></label>
     <label>关联工单<select name="ticketId"><option value="">仅审查项目版本</option>${open.map((t) => `<option value="${e(t.id)}" ${params.get('ticket') === t.id ? 'selected' : ''}>${e(t.title)}</option>`).join('')}</select></label>
     <button class="primary">${icon('review')}提交审查</button></div></form>`
        : ''
    }
   </section>${settings(config, project.owner)}<div class="stack" id="jobResults"></div>`
    const reload = () => reviewPane({ project, call, data, params, stamp })
    const save = async (fn) => {
      pane.dataset.saving = 'true'
      try {
        await fn()
      } finally {
        delete pane.dataset.saving
      }
    }
    if ($('enableJudge'))
      handle($('enableJudge'), (ev) =>
        save(async () => {
          const form = new FormData(ev.target)
          const rotate = ev.submitter?.value === 'rotate'
          if (rotate && config.connected && !confirm('原评测密钥将失效，确认重置？')) return
          const r = await call(
            'judge-config',
            auto
              ? {
                  q3: Number(form.get('q3')),
                  q4: Number(form.get('q4')),
                  autoPush: form.has('autoPush'),
                  githubRunner: form.has('githubRunner'),
                  rotate,
                }
              : {
                  items: String(form.get('items'))
                    .split('\n')
                    .map((t) => t.trim())
                    .filter(Boolean),
                },
          )
          if (!pane.isConnected) return
          await reload()
          if (!pane.isConnected) return
          if (r.token) {
            $('key').textContent = r.token
            $('judgeKey').hidden = false
            $('savedKey').onclick = () => {
              $('key').textContent = ''
              $('judgeKey').hidden = true
            }
          }
          message('已保存本项目的交付规则', true)
        }),
      )
    if ($('submitJob'))
      handle($('submitJob'), (ev) =>
        save(async () => {
          const r = await call('judge', Object.fromEntries(new FormData(ev.target)))
          if (!pane.isConnected) return
          await reload()
          if (!pane.isConnected) return
          const old = pane.querySelector('[data-history="' + r.id + '"]')
          if (old) old.open = true
          message(r.replayed ? '该版本已有审查记录，已复用。' : '已提交，审查结果将自动更新。', true)
        }),
      )
    $('jobResults').onclick = async (ev) => {
      const button = ev.target.closest('button')
      if (!button || button.disabled) return
      const d = button.dataset
      if (
        !confirm(
          d.deliver
            ? '确认登记该版本为最终交付？不会修改 GitHub。'
            : d.retryCheck
              ? '重试异常检查？'
              : '确认此项审查结论？退回后需提交新版本。',
        )
      )
        return
      button.disabled = true
      try {
        await save(async () => {
          if (d.deliver) await call('deliver', { id: d.deliver })
          else if (d.retryCheck) await call('judge', { revision: d.retryCheck })
          else await call('judge-manual', { id: d.pass || d.reject, pass: !!d.pass })
          if (pane.isConnected) await reviewPane({ project, call, data, params, stamp })
        })
      } catch (err) {
        message(err.message)
      } finally {
        button.disabled = false
      }
    }
  }
  if ($('judgePresence')) $('judgePresence').innerHTML = health
  if (pane.results !== results || !update) {
    const keys = new Set([...pane.querySelectorAll('[data-history][open]')].map((el) => el.dataset.history))
    $('jobResults').innerHTML = results
    for (const el of pane.querySelectorAll('[data-history]')) el.open = keys.has(el.dataset.history)
    pane.results = results
  }
}
