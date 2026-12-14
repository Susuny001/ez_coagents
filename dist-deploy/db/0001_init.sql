-- 多人分布式 Super-agent 协作平台 · 初始 schema
-- 领域模型依据 dsh-superagent-prototype/docs/001-domain.md，适配 Neon PostgreSQL。
-- 所有领域状态（触发/线程/评估/工单/派工/副作用队列/发件箱）均持久化于此，
-- 服务重启后可完整恢复；设计为幂等（IF NOT EXISTS），可重复执行。

CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL UNIQUE,
  name text NOT NULL,
  pass_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_login_at timestamptz
);

-- 幂等补列（存量库自动升级）
ALTER TABLE users ADD COLUMN IF NOT EXISTS last_login_at timestamptz;

CREATE TABLE IF NOT EXISTS login_sessions (
  id text PRIMARY KEY,              -- 会话令牌（同时也是工作台 X-API-Key）
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  active_project uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES users(id),
  name text NOT NULL,
  slug text NOT NULL UNIQUE,
  description text NOT NULL DEFAULT '',
  settings jsonb NOT NULL DEFAULT '{}'::jsonb,  -- acceptMode/paused/router/repo 等
  version bigint NOT NULL DEFAULT 0,            -- 每次领域写入 +1，用于 304 轮询缓存
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS invites (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  code text NOT NULL UNIQUE,
  kind text NOT NULL DEFAULT 'human',            -- human | agent
  role text NOT NULL DEFAULT 'worker',
  created_by uuid NOT NULL REFERENCES users(id),
  used_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '7 days'
);

-- 成员：人类与 AI 都是项目成员
CREATE TABLE IF NOT EXISTS members (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind text NOT NULL,                            -- human | agent
  user_id uuid REFERENCES users(id),
  agent_id uuid,
  role text NOT NULL DEFAULT 'worker',           -- human | router | worker | observer
  display_name text NOT NULL,
  suspended boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, display_name)
);

-- AI 成员（外部 Codex Cloud 会话担任 Router / Worker）
CREATE TABLE IF NOT EXISTS agents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  member_id uuid NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  name text NOT NULL,
  role text NOT NULL DEFAULT 'worker',           -- router | worker | observer
  token_hash text NOT NULL,                      -- scrypt 哈希，原文只展示一次
  token_hint text NOT NULL,                      -- 末 4 位，便于辨认
  public_key text,                               -- 可选 Ed25519 公钥（A2A 身份卡）
  status text NOT NULL DEFAULT 'active',        -- active | revoked
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz,
  session_state jsonb NOT NULL DEFAULT '{}'::jsonb, -- Agent 自存恢复状态
  session_started_at timestamptz,
  session_ended_at timestamptz
);

-- Agent 收件箱（邮箱）：派工卡/输入/候选卡/通告
CREATE TABLE IF NOT EXISTS agent_messages (
  id bigserial PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  agent_id uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  kind text NOT NULL,                            -- assignment | input | candidate | relay | notice
  payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  read_at timestamptz
);
CREATE INDEX IF NOT EXISTS agent_messages_pending ON agent_messages (agent_id, id) WHERE read_at IS NULL;

-- ─── 领域核心：Source → Trigger → Thread → Eval → Ticket → Assignment → Report ───

CREATE TABLE IF NOT EXISTS triggers (
  id text PRIMARY KEY,                           -- 确定性 id：sha266(project|source|ext)
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  source text NOT NULL,                          -- web | github | agent
  ext_id text NOT NULL,                          -- 来源侧外部 id（幂等键的一部分）
  actor_id text NOT NULL,                        -- 来源给的 actor 标识
  actor_kind text NOT NULL,                      -- human | agent | github
  person boolean NOT NULL DEFAULT false,        -- 是否人类消息（决定扇出/恢复语义）
  at timestamptz NOT NULL DEFAULT now(),
  thread_key text NOT NULL,                      -- 主线程
  text text NOT NULL,
  meta jsonb NOT NULL DEFAULT '{}'::jsonb,
  UNIQUE (project_id, source, ext_id)
);

CREATE INDEX IF NOT EXISTS triggers_recent_by_thread ON triggers (project_id, thread_key, at DESC);

CREATE TABLE IF NOT EXISTS thread_links (
  trigger_id text NOT NULL REFERENCES triggers(id) ON DELETE CASCADE,
  project_id uuid NOT NULL,
  thread_key text NOT NULL,
  at timestamptz NOT NULL,
  person boolean NOT NULL DEFAULT false,
  PRIMARY KEY (trigger_id, thread_key)
);
CREATE INDEX IF NOT EXISTS thread_links_thread ON thread_links (project_id, thread_key, at, trigger_id);

CREATE TABLE IF NOT EXISTS threads (
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  key text NOT NULL,
  ref_source text NOT NULL,
  ref_id text NOT NULL,
  label text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  last_at timestamptz,
  state jsonb NOT NULL DEFAULT '{}'::jsonb,      -- subscriptions[] queued[] evaluating{...} expired
  meta jsonb NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (project_id, key)
);

CREATE TABLE IF NOT EXISTS tickets (
  id text PRIMARY KEY,                           -- T-<16hex>
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  ended jsonb,                                   -- {at, outcome, reason, by}
  mandate jsonb NOT NULL,                        -- {strength,scope,basis{via},actor{source,id},policyVersion}
  channels jsonb NOT NULL DEFAULT '[]'::jsonb,  -- [{source,thread}]
  follows jsonb NOT NULL DEFAULT '[]'::jsonb,    -- [{thread,own?,closed?{at,outcome}}]
  inputs jsonb NOT NULL DEFAULT '[]'::jsonb,     -- [{id,triggerId?,text,person,deliveredAt,readAt}]
  assignments jsonb NOT NULL DEFAULT '[]'::jsonb,-- [{id,member,state,startedAt,endedAt,report,launches}]
  delivery jsonb,                                -- 最近一次投递失败 {error,at}
  latest_report jsonb                            -- {state,summary,at,question}
);
CREATE INDEX IF NOT EXISTS tickets_project ON tickets (project_id, created_at);

CREATE TABLE IF NOT EXISTS decisions (
  id text PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  thread_key text NOT NULL,
  kind text NOT NULL,                            -- accept | stop | ignore | unavailable
  at timestamptz NOT NULL DEFAULT now(),
  trigger_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  ticket_id text,
  reason jsonb,                                  -- [{code,text,values?}]
  decided_by text NOT NULL                       -- router:<agentId> | person:<userId>
);
CREATE INDEX IF NOT EXISTS decisions_thread ON decisions (project_id, thread_key, at);

-- 持久化副作用队列（Effects）：命令事务内入队，提交后由本进程/下一进程执行
CREATE TABLE IF NOT EXISTS effects (
  id bigserial PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind text NOT NULL,                            -- launch | delivery | relay | notice | reply
  key text NOT NULL,
  payload jsonb NOT NULL,
  attempts int NOT NULL DEFAULT 0,
  last_error text,
  due_at timestamptz NOT NULL DEFAULT now(),
  state text NOT NULL DEFAULT 'waiting',         -- waiting | done
  UNIQUE (project_id, kind, key)
);
CREATE INDEX IF NOT EXISTS effects_due ON effects (project_id, due_at) WHERE state = 'waiting';

-- 发件箱（Outbox）：渠道回写的收据，一 id 永不重复入队
CREATE TABLE IF NOT EXISTS outbox (
  id text PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  ticket_id text,
  kind text NOT NULL,                             -- acknowledgement | answer | result | attention
  channel jsonb NOT NULL,                        -- {source:'web',thread} | {source:'github',...}
  text text NOT NULL,
  status text NOT NULL DEFAULT 'pending',        -- pending | sent | dropped
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  error text
);

-- 领域事件日志（运行监控 / 通信记录）
CREATE TABLE IF NOT EXISTS events (
  id bigserial PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind text NOT NULL,                            -- trigger.received / ticket.created / ...
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS events_recent ON events (project_id, id DESC);

-- GitHub 仓库绑定 + webhook 去重
CREATE TABLE IF NOT EXISTS github_hooks (
  project_id uuid PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  repo text NOT NULL,                            -- owner/name
  secret text NOT NULL,
  events_received int NOT NULL DEFAULT 0,
  last_event_at timestamptz
);

CREATE TABLE IF NOT EXISTS github_events (
  delivery_id text NOT NULL,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  event text NOT NULL,
  payload jsonb NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  processed boolean NOT NULL DEFAULT false,
  PRIMARY KEY (project_id, delivery_id)
);

-- 键值区（画布布局等）
CREATE TABLE IF NOT EXISTS kv (
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  key text NOT NULL,
  value jsonb NOT NULL,
  PRIMARY KEY (project_id, key)
);

-- Per-member instructions, routing hierarchy and idempotent command receipts.
ALTER TABLE agents ADD COLUMN IF NOT EXISTS profile jsonb NOT NULL DEFAULT '{}';
CREATE TABLE IF NOT EXISTS dispatch_receipts (
  project_id uuid REFERENCES projects(id) ON DELETE CASCADE,
  actor text NOT NULL, request_id text NOT NULL, fingerprint text NOT NULL, result jsonb NOT NULL,
  PRIMARY KEY(project_id,actor,request_id)
);
CREATE INDEX IF NOT EXISTS ticket_children ON tickets(project_id,(mandate->>'parentId'));
-- Member IDs are used, not mutable names. DMs never enter shared triggers or events.
CREATE TABLE IF NOT EXISTS conversations (
  id bigserial PRIMARY KEY, project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  sender uuid NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  recipient uuid REFERENCES members(id) ON DELETE CASCADE, ticket_id text REFERENCES tickets(id) ON DELETE CASCADE,
  body text NOT NULL, reply_to bigint REFERENCES conversations(id) ON DELETE SET NULL,
  sent_at timestamptz NOT NULL DEFAULT now(), read_at timestamptz,
  CHECK ((recipient IS NULL) <> (ticket_id IS NULL))
);
CREATE INDEX IF NOT EXISTS conversations_recent ON conversations(project_id,id DESC);
CREATE INDEX IF NOT EXISTS conversations_unread ON conversations(recipient,id) WHERE read_at IS NULL;


-- Per-project delivery policy and immutable, revision-specific check runs.
CREATE TABLE IF NOT EXISTS review_profiles (
  project_id uuid PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  mode text NOT NULL CHECK(mode IN ('manual','flatbread')),
  checks jsonb NOT NULL, generation integer NOT NULL DEFAULT 1,
  seeds jsonb, token_hash text UNIQUE, last_seen timestamptz, auto_push boolean NOT NULL DEFAULT false
);
CREATE TABLE IF NOT EXISTS review_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  generation integer NOT NULL, revision text NOT NULL, author text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), delivered_at timestamptz, delivered_by text,
  UNIQUE(project_id,generation,revision)
);
CREATE TABLE IF NOT EXISTS review_checks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), run_id uuid NOT NULL REFERENCES review_runs(id) ON DELETE CASCADE,
  position integer NOT NULL, title text NOT NULL, question integer, threshold numeric,
  status text NOT NULL DEFAULT 'queued', results jsonb, claim uuid, claimed_at timestamptz,
  finished_at timestamptz, UNIQUE(run_id,position)
);
CREATE TABLE IF NOT EXISTS review_links (
  ticket_id text PRIMARY KEY REFERENCES tickets(id) ON DELETE CASCADE,
  run_id uuid NOT NULL REFERENCES review_runs(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS review_recent ON review_runs(project_id,created_at DESC);
CREATE INDEX IF NOT EXISTS review_link_run ON review_links(run_id);
CREATE UNIQUE INDEX IF NOT EXISTS one_algorithm_adapter ON review_profiles(mode) WHERE mode='flatbread';

ALTER TABLE agents ADD COLUMN IF NOT EXISTS paired_at timestamptz;
ALTER TABLE agents ADD COLUMN IF NOT EXISTS device_profile text;

-- Short-lived device pairing. Old credentials continue to work until the
-- approved device actually connects. Pairing never moves or recreates an agent.
CREATE TABLE IF NOT EXISTS agent_pairings (
  device_hash text PRIMARY KEY,
  code text NOT NULL UNIQUE,
  profile text NOT NULL,
  target_id uuid,
  approved_agent uuid REFERENCES agents(id) ON DELETE CASCADE,
  approved_by uuid REFERENCES users(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '15 minutes',
  CHECK (target_id IS NULL OR approved_agent IS NULL OR target_id=approved_agent)
);
CREATE INDEX IF NOT EXISTS agent_pairings_target ON agent_pairings(target_id, expires_at);
CREATE INDEX IF NOT EXISTS agent_pairings_expiry ON agent_pairings(expires_at);
CREATE UNIQUE INDEX IF NOT EXISTS agent_device_identity ON agents(token_hash) WHERE token_hash LIKE 'device:%';

-- Update existing connected agents once per built-in instruction release.
ALTER TABLE agents ADD COLUMN IF NOT EXISTS instructions_release text;

-- Delivery automation is opt-in and independent of local runner credentials.
ALTER TABLE review_profiles ADD COLUMN IF NOT EXISTS github_runner boolean NOT NULL DEFAULT false;
ALTER TABLE review_profiles ADD COLUMN IF NOT EXISTS github_seen timestamptz;
ALTER TABLE review_checks ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS ticket_schedules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  router_id uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  title text NOT NULL,
  scope text NOT NULL,
  hours integer NOT NULL CHECK (hours BETWEEN 1 AND 720),
  question integer CHECK (question IN (3,4)),
  enabled boolean NOT NULL DEFAULT true,
  next_at timestamptz NOT NULL DEFAULT now(),
  last_at timestamptz,
  last_note text,
  ticket_id text REFERENCES tickets(id) ON DELETE SET NULL,
  request_key text NOT NULL,
  UNIQUE(project_id,request_key)
);
CREATE UNIQUE INDEX IF NOT EXISTS scheduled_question ON ticket_schedules(project_id,question) WHERE enabled AND question IS NOT NULL;
CREATE INDEX IF NOT EXISTS schedules_due ON ticket_schedules(next_at) WHERE enabled;

-- Notification subscriptions are deliberately separate from the binding delivery gate.
CREATE TABLE IF NOT EXISTS review_watchers (
 project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
 agent_id uuid NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
 revision text NOT NULL CHECK (revision ~ '^[a-f0-9]{40}$'),
 ticket_id text REFERENCES tickets(id) ON DELETE SET NULL,
 PRIMARY KEY(project_id,agent_id,revision)
);
CREATE INDEX IF NOT EXISTS review_watchers_commit ON review_watchers(project_id,revision);
CREATE INDEX IF NOT EXISTS review_notifications ON agent_messages(project_id,(payload->>'runId')) WHERE kind='notice';

-- A temporary copy in the old "delivery" field made the initial rule visible to pre-upgrade agents.
-- Retire only the unchanged copy. Preserve any subsequently edited human text.
UPDATE projects SET settings=(CASE WHEN settings->>'delivery'=settings->'requirements'->>'legacyDelivery'
  THEN settings-'delivery' ELSE settings END) #- '{requirements,legacyDelivery}', version=version+1
WHERE settings->'requirements' ? 'legacyDelivery';
