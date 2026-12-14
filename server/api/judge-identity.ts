import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose'

const issuer = 'https://token.actions.githubusercontent.com'
const keys = createRemoteJWKSet(new URL(issuer + '/.well-known/jwks'), { timeoutDuration: 5000 })
const repo = 'Susuny001/ez_coagents'
const workflow = repo + '/.github/workflows/flatbread-judge.yml@refs/heads/main'

// Only the trusted controller on main can report. Submissions live in a different repository.
// Refuse PRs, reusable workflow substitutions and tokens for another service.
export async function verifiedJudge(token: string, getKey: JWTVerifyGetKey = keys) {
  if (!token.startsWith('eyJ') || token.length > 12000) return false
  try {
    const { payload: p } = await jwtVerify(token, getKey, {
      issuer,
      audience: 'https://cowork.traesite.cn/api/v1/judge',
      algorithms: ['RS256'],
      maxTokenAge: '10 minutes',
      requiredClaims: ['exp', 'iat', 'sub'],
      clockTolerance: 10,
    })
    return (
      p.repository_id === '1488520676' &&
      p.repository_owner_id === '220876512' &&
      p.repository === repo &&
      p.ref === 'refs/heads/main' &&
      p.workflow_ref === workflow &&
      (!p.job_workflow_ref || p.job_workflow_ref === workflow) &&
      p.runner_environment === 'github-hosted' &&
      (p.event_name === 'schedule' || p.event_name === 'workflow_dispatch')
    )
  } catch {
    return false
  }
}
