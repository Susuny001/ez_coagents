import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPair, SignJWT } from 'jose'
import { verifiedJudge } from '../dist/api/judge-identity.js'

test('judge requires a signed, recent token from the controller workflow on main', async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256')
  const claims = {
    repository: 'Susuny001/ez_coagents',
    repository_id: '1488520676',
    repository_owner_id: '220876512',
    workflow_ref: 'Susuny001/ez_coagents/.github/workflows/flatbread-judge.yml@refs/heads/main',
    ref: 'refs/heads/main',
    event_name: 'schedule',
    runner_environment: 'github-hosted',
    sub: 'repo:Susuny001/ez_coagents:ref:refs/heads/main',
    iss: 'https://token.actions.githubusercontent.com',
    aud: 'https://cowork.traesite.cn/api/v1/judge',
    exp: Math.floor(Date.now() / 1000) + 60,
  }
  const verify = async (override) =>
    verifiedJudge(
      await new SignJWT({ ...claims, ...override })
        .setProtectedHeader({ alg: 'RS256' })
        .setIssuedAt()
        .sign(privateKey),
      async () => publicKey,
    )
  assert(await verify({}))
  assert(await verify({ event_name: 'workflow_dispatch' }))
  for (const invalid of [
    { event_name: 'pull_request' },
    { repository_id: 'other' },
    { workflow_ref: 'other' },
    { ref: 'refs/heads/dev' },
    { job_workflow_ref: 'other' },
    { aud: 'other' },
    { iss: 'other' },
    { runner_environment: 'self-hosted' },
    { exp: 1 },
  ])
    assert.equal(await verify(invalid), false)
  assert.equal(await verifiedJudge('judge_invalid'), false)
})
