// Build gate. Inspect the shipped CLI itself rather than maintaining another help list.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { roles, instructions, commandsFor, release } from '../dist/api/instructions.js'

const cli = readFileSync('cli/codex-agent.mjs', 'utf8')
const help = execFileSync(process.execPath, ['cli/codex-agent.mjs', 'help'], { encoding: 'utf8' }).replace(
  /\bv\d+\.\d+\.\d+\b/,
  '',
)
const cases = new Set([...cli.matchAll(/case ['"]([a-z][\w-]*)['"]:/g)].map((m) => m[1]))
assert(cli.includes("cmd === 'profiles'"))
cases.add('profiles')
const flags = [...new Set(cli.slice(cli.indexOf('async function main()')).match(/--[a-z][\w-]*/g))].sort()
const published = new Set(roles.flatMap((r) => commandsFor(r, true).map((c) => c.split(' ')[0])))
// Backwards-compatible aliases and the explicitly disabled transfer command.
for (const internal of ['loop', 'overview', 'judge', 'transfer']) cases.delete(internal)
assert.deepEqual(
  [...cases].sort(),
  [...published].sort(),
  '请将新增或变更的 CLI 用法分配给正确角色，并更新系统提示词',
)
for (const r of roles) {
  const text = instructions(r)
  for (const key of ['instructions', 'status', 'inbox-read', 'watch --wait 60', 'discussion'])
    assert(text.includes(key), r + ' 缺少 ' + key)
  const commands = commandsFor(r)
  assert(commands.includes('requirements') && text.includes('requirements'))
  assert.equal(commands.includes('requirement'), r === 'router')
  assert.equal(commands.includes('requirement-check'), r !== 'observer')
  if (r !== 'observer')
    for (const key of ['requirement-check', 'pass', 'fix', 'conflict']) assert(text.includes(key))
  assert(!text.includes('烧饼'))
  assert(instructions(r, {}, {}, 'flatbread').includes('烧饼'))
  assert(!instructions(r, {}, {}, 'manual').includes('烧饼'))
}
for (const key of [
  'reviewQueue',
  'needsHelp',
  'handoff.workers',
  'goal-create',
  'milestone',
  'ticket-create --parent',
  'latest_report.at',
  'approve',
  'return',
  'exit --confirm-exit',
])
  assert(instructions('router').includes(key), '总工缺少 ' + key)
assert(!commandsFor('worker').includes('ticket-create --parent'))
assert(
  !commandsFor('observer').some((c) =>
    ['report', 'deliver', 'review', 'comment', 'approve', 'dm', 'message'].includes(c),
  ),
)

const contract = createHash('sha256')
  .update(JSON.stringify([help, flags, [...cases].sort()]))
  .digest('hex')
  .slice(0, 12)
const file = 'docs/role-prompts.md'
const previous = existsSync(file) ? readFileSync(file, 'utf8') : ''
const old = previous.match(/<!-- cli:(\w+) instructions:(\w+) -->/)
if (old && old[1] !== contract && old[2] === release)
  throw new Error('CLI 用法已改变。先在 server/api/instructions.ts 更新角色指令，再执行 npm run prompts:update。')

const titles = { router: '总工 Router', worker: '执行者 Worker', observer: '观察员 Observer' }
const sections = roles.map((role) => {
  const text = instructions(role)
    .replace(/^【(.+)】$/gm, '\n### $1\n')
    .replace(/\n{3,}/g, '\n\n')
  return (
    '## ' +
    titles[role] +
    '\n\n' +
    text +
    '\n\n' +
    (role === 'worker' ? '普通执行者的可用命令如下。组长授权见正文。' : '可用命令如下。') +
    '\n\n```text\n' +
    commandsFor(role).join(' ') +
    '\n```'
  )
})
const document =
  [
    '# 协作平台角色系统提示词',
    '<!-- cli:' + contract + ' instructions:' + release + ' -->',
    '本文由 `npm run prompts:update` 生成。项目负责人可在「团队成员 → 角色系统提示词」查看具体成员的实际版本。成员用 `instructions`、`connect` 或 `status` 读取自己的完整指令。',
    '以下为通用内容。平台按项目附加目标、对应角色要求、个人说明、岗位、上级和验收标准。项目专用评测规则仅在该项目启用时追加。',
    ...sections,
  ].join('\n\n') + '\n'
if (process.argv.includes('--write')) writeFileSync(file, document)
else if (previous !== document)
  throw new Error(
    '三类角色指令或 CLI 用法与快照不一致。核对后运行 npm run prompts:update 并提交 docs/role-prompts.md。',
  )
console.log('系统提示词检查通过 · ' + release + ' · ' + published.size + ' 条 CLI 命令')
