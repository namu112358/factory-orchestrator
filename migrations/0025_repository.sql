-- 同じコードをリポジトリごとに分けて配り、D1 は 1 つを共有する（Issue #135。docs/design/repositories.md）。
-- 記録の表に、リポジトリの列（owner/name）を足す。書く所は、Worker の設定 GITHUB_REPOSITORY の値を入れる（src/repository.ts）。
--
-- 今ある行の扱い: 足した列は、既定の値の空文字（''）になる。リポジトリの実物の名前をこのファイルに書かないため、ここでは埋めない。
--   当てた後に、queries/backfill-repository.sql（今の GITHUB_REPOSITORY の値に置き換えて流す）で埋める（docs/design/repositories.md）。
--   埋める前でも行は読める（列が '' なだけ）。2 つめのリポジトリに配る前に、必ず埋める。
--
-- 別のリポジトリの同じ番号とぶつかる表は、主キーにリポジトリを含めて作り直す（SQLite は主キーを ALTER で変えられない）:
--   runs (issue, run)・pull_requests (pr)・pr_revisions (pr, sha)・director_inbox (delivery_id。突き合わせ・生存の知らせの ID は
--   Issue の番号から作る)・slack_notices (id。毎時のまとめの ID は時間帯から作る)・rejected_requests (分・口ごとの数)。
--   今ある行は、そのまま写す（リポジトリの列は ''）。
-- ほかの表は、ID が乱数・GitHub の ID・セッションの ID で、リポジトリをまたいでもぶつからないので、列を足すだけにする。
--   前の決まりだけが書く表（routine_fires・reconcile_fixes など。Issue #154 で書く所が消える）も、列を足すだけにする
--   （reconcile_fixes の ID は Issue の番号から作るので、別のリポジトリの同じ時間帯・Issue・理由の行は捨てられる。前の決まりを
--   2 つめのリポジトリで動かさない前提）。
-- Issue の番号・PR の番号で引く索引は、リポジトリを頭に足した形に作り直す。
--
-- ビュー（review_rounds・run_costs・turn_intervals）は、作り直す表を参照するので先に消し、リポジトリで結ぶ形で作り直す
-- （SQLite は、表の名前を変えるとき、無い表を参照するビューがあると落ちる）。
--
-- 移る間の一意の索引: 前の Worker は、作り直した表に、前の鍵の ON CONFLICT（delivery_id・(issue, run)・pr・(pr, sha)・id・
--   (minute, port, method, status, reason, key_kind)）で書く。SQLite は、ON CONFLICT の鍵に合う一意の制約が無いと、文ごと落とす
--   （受け箱と同じ batch の Webhook・/signal・OTLP の記録まで落ちる）。そこで、作り直した表に、前の鍵の一意の索引（*_single）を
--   最後に足す。1 つのリポジトリの間は、前の Worker も新しい Worker も書ける。この索引は 2 つのリポジトリの場面と両立しない
--   （別のリポジトリの同じ番号を断る）ので、2 つめのリポジトリを配る前に 0031_repository_split.sql で消す。
--
-- 当て直し: 落ちた後に流し直せるよう、ビュー・索引・作り直しの途中の表は IF EXISTS・IF NOT EXISTS で書く。列を足す文
--   （ALTER TABLE ... ADD COLUMN）だけは SQLite で条件を付けられないので、途中で止まったときの手順は docs/design/repositories.md。
--
-- 配る順（docs/design/repositories.md）: queries/repository-precheck.sql で確かめる → このマイグレーションを当てる →
--   queries/backfill-repository.sql を流す → すぐに Worker を配る → 配った直後に backfill-repository.sql をもう 1 度流す →
--   落ち着いたら（2 つめのリポジトリを配る前に）0031_repository_split.sql を当てる。

-- 1. ビューを消す（16・19 で作ったもの。7 で作り直す）
DROP VIEW IF EXISTS review_rounds;
DROP VIEW IF EXISTS run_costs;
DROP VIEW IF EXISTS turn_intervals;

-- 2. 受け箱（主キーを (repository, delivery_id) に）。列の意味は 0002・0003・0015・0016・0022 と同じ
DROP TABLE IF EXISTS director_inbox_next;
CREATE TABLE director_inbox_next (
  repository TEXT NOT NULL DEFAULT '',
  delivery_id TEXT NOT NULL,
  issue INTEGER NOT NULL,
  event TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  forwarded_at INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  skipped_at INTEGER,
  change TEXT,
  pull TEXT,
  people TEXT,
  PRIMARY KEY (repository, delivery_id)
);

INSERT INTO director_inbox_next
  (repository, delivery_id, issue, event, received_at, forwarded_at, attempts, last_error, skipped_at,
   change, pull, people)
SELECT '', delivery_id, issue, event, received_at, forwarded_at, attempts, last_error, skipped_at,
       change, pull, people
FROM director_inbox;

DROP TABLE director_inbox;
ALTER TABLE director_inbox_next RENAME TO director_inbox;

CREATE INDEX IF NOT EXISTS director_inbox_pending ON director_inbox (repository, received_at, delivery_id)
  WHERE forwarded_at IS NULL AND skipped_at IS NULL;

-- 3. 回・PR・PR の版（主キーにリポジトリを含める）。列の意味は 0016・0019・0022 と同じ
DROP TABLE IF EXISTS runs_next;
CREATE TABLE runs_next (
  repository TEXT NOT NULL DEFAULT '',
  issue INTEGER NOT NULL,
  run INTEGER NOT NULL,
  job TEXT,
  requested_at INTEGER,
  fired_at INTEGER,
  claimed_at INTEGER,
  ended_at INTEGER,
  end_kind TEXT CHECK (end_kind IN ('done', 'expired', 'fire-failed', 'superseded')),
  outcome TEXT,
  fire_failures INTEGER,
  session_id TEXT,
  owner TEXT,
  PRIMARY KEY (repository, issue, run)
);

INSERT INTO runs_next
  (repository, issue, run, job, requested_at, fired_at, claimed_at, ended_at, end_kind, outcome,
   fire_failures, session_id, owner)
SELECT '', issue, run, job, requested_at, fired_at, claimed_at, ended_at, end_kind, outcome,
       fire_failures, session_id, owner
FROM runs;

DROP TABLE runs;
ALTER TABLE runs_next RENAME TO runs;

CREATE INDEX IF NOT EXISTS runs_requested ON runs (requested_at);

DROP TABLE IF EXISTS pull_requests_next;
CREATE TABLE pull_requests_next (
  repository TEXT NOT NULL DEFAULT '',
  pr INTEGER NOT NULL,
  issue INTEGER,
  head_ref TEXT,
  author TEXT,
  opened_at INTEGER,
  ready_at INTEGER,
  merged_at INTEGER,
  closed_at INTEGER,
  merge_sha TEXT,
  updated_at INTEGER,
  PRIMARY KEY (repository, pr)
);

INSERT INTO pull_requests_next
  (repository, pr, issue, head_ref, author, opened_at, ready_at, merged_at, closed_at, merge_sha, updated_at)
SELECT '', pr, issue, head_ref, author, opened_at, ready_at, merged_at, closed_at, merge_sha, updated_at
FROM pull_requests;

DROP TABLE pull_requests;
ALTER TABLE pull_requests_next RENAME TO pull_requests;

CREATE INDEX IF NOT EXISTS pull_requests_issue ON pull_requests (repository, issue, pr);

DROP TABLE IF EXISTS pr_revisions_next;
CREATE TABLE pr_revisions_next (
  repository TEXT NOT NULL DEFAULT '',
  pr INTEGER NOT NULL,
  sha TEXT NOT NULL,
  seq INTEGER NOT NULL,
  issue INTEGER,
  run INTEGER,
  additions INTEGER,
  deletions INTEGER,
  changed_files INTEGER,
  first_seen_at INTEGER NOT NULL,
  PRIMARY KEY (repository, pr, sha)
);

INSERT INTO pr_revisions_next
  (repository, pr, sha, seq, issue, run, additions, deletions, changed_files, first_seen_at)
SELECT '', pr, sha, seq, issue, run, additions, deletions, changed_files, first_seen_at
FROM pr_revisions;

DROP TABLE pr_revisions;
ALTER TABLE pr_revisions_next RENAME TO pr_revisions;

CREATE INDEX IF NOT EXISTS pr_revisions_issue ON pr_revisions (repository, issue, run);

-- 4. Slack の知らせ・断ったリクエスト（主キーにリポジトリを含める）。列の意味は 0018・0013 と同じ
DROP TABLE IF EXISTS slack_notices_next;
CREATE TABLE slack_notices_next (
  repository TEXT NOT NULL DEFAULT '',
  id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('dm', 'digest')),
  issue INTEGER,
  count INTEGER,
  slack_id TEXT,
  reason TEXT,
  result TEXT CHECK (result IN ('sent', 'skipped', 'retry', 'gave-up')),
  detail TEXT,
  http_status INTEGER,
  slack_error TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  lease_until INTEGER,
  at INTEGER NOT NULL,
  PRIMARY KEY (repository, id)
);

INSERT INTO slack_notices_next
  (repository, id, kind, issue, count, slack_id, reason, result, detail, http_status, slack_error,
   attempts, lease_until, at)
SELECT '', id, kind, issue, count, slack_id, reason, result, detail, http_status, slack_error,
       attempts, lease_until, at
FROM slack_notices;

DROP TABLE slack_notices;
ALTER TABLE slack_notices_next RENAME TO slack_notices;

CREATE INDEX IF NOT EXISTS slack_notices_issue ON slack_notices (repository, issue, at);
CREATE INDEX IF NOT EXISTS slack_notices_kind ON slack_notices (kind, at);

DROP TABLE IF EXISTS rejected_requests_next;
CREATE TABLE rejected_requests_next (
  repository TEXT NOT NULL DEFAULT '',
  minute INTEGER NOT NULL,
  port TEXT NOT NULL CHECK (port IN (
    'github', 'signal', 'claim', 'done', 'owner', 'state', 'otlp-logs', 'otlp-metrics', 'otlp-traces', 'other'
  )),
  method TEXT NOT NULL CHECK (method IN (
    'GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'OTHER'
  )),
  status INTEGER NOT NULL,
  reason TEXT NOT NULL,
  key_kind TEXT NOT NULL CHECK (key_kind IN (
    'header', 'bearer', 'authorization-other', 'signature', 'none'
  )),
  count INTEGER NOT NULL,
  first_at INTEGER NOT NULL,
  last_at INTEGER NOT NULL,
  PRIMARY KEY (repository, minute, port, method, status, reason, key_kind)
);

INSERT INTO rejected_requests_next
  (repository, minute, port, method, status, reason, key_kind, count, first_at, last_at)
SELECT '', minute, port, method, status, reason, key_kind, count, first_at, last_at
FROM rejected_requests;

DROP TABLE rejected_requests;
ALTER TABLE rejected_requests_next RENAME TO rejected_requests;

CREATE INDEX IF NOT EXISTS rejected_requests_port ON rejected_requests (port, status, reason, minute);

-- 5. 列を足すだけの表（作り直しの後に置く。落ちて流し直すとき、作り直しとビューは条件付きで通るが、この文は通らないため。
--    この節の途中で止まったら、残りの文を手で流す。docs/design/repositories.md）
ALTER TABLE github_events ADD COLUMN repository TEXT NOT NULL DEFAULT '';
ALTER TABLE session_signals ADD COLUMN repository TEXT NOT NULL DEFAULT '';
ALTER TABLE tasks ADD COLUMN repository TEXT NOT NULL DEFAULT '';
ALTER TABLE turn_transitions ADD COLUMN repository TEXT NOT NULL DEFAULT '';
ALTER TABLE director_actions ADD COLUMN repository TEXT NOT NULL DEFAULT '';
ALTER TABLE director_stale_events ADD COLUMN repository TEXT NOT NULL DEFAULT '';
ALTER TABLE reconcile_runs ADD COLUMN repository TEXT NOT NULL DEFAULT '';
ALTER TABLE reconcile_fixes ADD COLUMN repository TEXT NOT NULL DEFAULT '';
ALTER TABLE routine_fires ADD COLUMN repository TEXT NOT NULL DEFAULT '';
ALTER TABLE routine_fire_attempts ADD COLUMN repository TEXT NOT NULL DEFAULT '';
ALTER TABLE routine_claims ADD COLUMN repository TEXT NOT NULL DEFAULT '';
ALTER TABLE routine_dones ADD COLUMN repository TEXT NOT NULL DEFAULT '';
ALTER TABLE otel_events ADD COLUMN repository TEXT NOT NULL DEFAULT '';
ALTER TABLE otel_metrics ADD COLUMN repository TEXT NOT NULL DEFAULT '';
ALTER TABLE otel_spans ADD COLUMN repository TEXT NOT NULL DEFAULT '';
ALTER TABLE github_writes ADD COLUMN repository TEXT NOT NULL DEFAULT '';
ALTER TABLE check_results ADD COLUMN repository TEXT NOT NULL DEFAULT '';
ALTER TABLE reviews ADD COLUMN repository TEXT NOT NULL DEFAULT '';
ALTER TABLE sessions ADD COLUMN repository TEXT NOT NULL DEFAULT '';
ALTER TABLE approval_waits ADD COLUMN repository TEXT NOT NULL DEFAULT '';
ALTER TABLE plan_shadow ADD COLUMN repository TEXT NOT NULL DEFAULT '';
ALTER TABLE status_writes ADD COLUMN repository TEXT NOT NULL DEFAULT '';

-- 6. Issue の番号・PR の番号で引く索引を、リポジトリを頭に足した形に作り直す
DROP INDEX IF EXISTS github_events_issue;
CREATE INDEX IF NOT EXISTS github_events_issue ON github_events (repository, issue, received_at);
DROP INDEX IF EXISTS github_events_pr;
CREATE INDEX IF NOT EXISTS github_events_pr ON github_events (repository, pr, received_at);
DROP INDEX IF EXISTS github_events_sha;
CREATE INDEX IF NOT EXISTS github_events_sha ON github_events (repository, pr, sha) WHERE sha IS NOT NULL;
DROP INDEX IF EXISTS session_signals_issue;
CREATE INDEX IF NOT EXISTS session_signals_issue ON session_signals (repository, issue, at);
DROP INDEX IF EXISTS tasks_issue;
CREATE INDEX IF NOT EXISTS tasks_issue ON tasks (repository, issue, received_at);
DROP INDEX IF EXISTS turn_transitions_issue;
CREATE INDEX IF NOT EXISTS turn_transitions_issue ON turn_transitions (repository, issue, at);
DROP INDEX IF EXISTS turn_transitions_processed;
CREATE INDEX IF NOT EXISTS turn_transitions_processed ON turn_transitions (repository, issue, processed_at);
DROP INDEX IF EXISTS director_actions_issue;
CREATE INDEX IF NOT EXISTS director_actions_issue ON director_actions (repository, issue, at);
DROP INDEX IF EXISTS director_stale_events_issue;
CREATE INDEX IF NOT EXISTS director_stale_events_issue ON director_stale_events (repository, issue, at);
DROP INDEX IF EXISTS reconcile_fixes_issue;
CREATE INDEX IF NOT EXISTS reconcile_fixes_issue ON reconcile_fixes (repository, issue, at);
DROP INDEX IF EXISTS routine_fires_issue;
CREATE INDEX IF NOT EXISTS routine_fires_issue ON routine_fires (repository, issue, run);
DROP INDEX IF EXISTS routine_fire_attempts_issue;
CREATE INDEX IF NOT EXISTS routine_fire_attempts_issue ON routine_fire_attempts (repository, issue, run, called_at);
DROP INDEX IF EXISTS routine_claims_issue;
CREATE INDEX IF NOT EXISTS routine_claims_issue ON routine_claims (repository, issue, run, received_at);
DROP INDEX IF EXISTS routine_dones_issue;
CREATE INDEX IF NOT EXISTS routine_dones_issue ON routine_dones (repository, issue, run, received_at);
DROP INDEX IF EXISTS otel_events_issue;
CREATE INDEX IF NOT EXISTS otel_events_issue ON otel_events (repository, issue, run, at);
DROP INDEX IF EXISTS otel_metrics_issue;
CREATE INDEX IF NOT EXISTS otel_metrics_issue ON otel_metrics (repository, issue, run, at);
DROP INDEX IF EXISTS otel_spans_issue;
CREATE INDEX IF NOT EXISTS otel_spans_issue ON otel_spans (repository, issue, run, start_at);
DROP INDEX IF EXISTS github_writes_issue;
CREATE INDEX IF NOT EXISTS github_writes_issue ON github_writes (repository, issue, at);
DROP INDEX IF EXISTS check_results_pr;
CREATE INDEX IF NOT EXISTS check_results_pr ON check_results (repository, pr, sha, name);
DROP INDEX IF EXISTS reviews_pr;
CREATE INDEX IF NOT EXISTS reviews_pr ON reviews (repository, pr, sha);
DROP INDEX IF EXISTS sessions_run;
CREATE INDEX IF NOT EXISTS sessions_run ON sessions (repository, issue, run);
DROP INDEX IF EXISTS approval_waits_issue;
CREATE INDEX IF NOT EXISTS approval_waits_issue ON approval_waits (repository, issue, entered_at);
DROP INDEX IF EXISTS plan_shadow_issue_at;
CREATE INDEX IF NOT EXISTS plan_shadow_issue_at ON plan_shadow (repository, issue, at);
DROP INDEX IF EXISTS status_writes_issue;
CREATE INDEX IF NOT EXISTS status_writes_issue ON status_writes (repository, issue, at);

-- 7. ビューを、リポジトリで結ぶ形で作り直す（出す列の頭に repository を足す。ほかの列と決め方は 16・19 と同じ）
CREATE VIEW IF NOT EXISTS review_rounds AS
WITH ci AS (
  SELECT repository, pr, sha, conclusion, started_at, completed_at,
         ROW_NUMBER() OVER (PARTITION BY repository, pr, sha ORDER BY completed_at DESC, id DESC) AS n
  FROM check_results
  WHERE name = 'check' AND app_slug = 'github-actions'
),
approval AS (
  SELECT repository, pr, sha, conclusion,
         ROW_NUMBER() OVER (PARTITION BY repository, pr, sha ORDER BY completed_at DESC, id DESC) AS n
  FROM check_results
  WHERE name = 'pullfrog-approval' AND app_slug = 'pullfrog'
),
review AS (
  SELECT repository, pr, sha, state, blocking_count, nonblocking_count, parsed,
         ROW_NUMBER() OVER (PARTITION BY repository, pr, sha ORDER BY submitted_at DESC, id DESC) AS n
  FROM reviews
  WHERE reviewer_kind = 'pullfrog' AND parsed IS NOT NULL
)
SELECT
  r.repository,
  r.pr,
  r.seq,
  r.sha,
  r.issue,
  r.run,
  r.additions,
  r.deletions,
  r.changed_files,
  r.first_seen_at,
  ci.conclusion AS check_conclusion,
  ci.completed_at - ci.started_at AS check_ms,
  approval.conclusion AS pullfrog_conclusion,
  review.state AS pullfrog_review_state,
  review.blocking_count,
  review.nonblocking_count,
  review.parsed AS review_parsed
FROM pr_revisions AS r
LEFT JOIN ci ON ci.repository = r.repository AND ci.pr = r.pr AND ci.sha = r.sha AND ci.n = 1
LEFT JOIN approval
  ON approval.repository = r.repository AND approval.pr = r.pr AND approval.sha = r.sha AND approval.n = 1
LEFT JOIN review
  ON review.repository = r.repository AND review.pr = r.pr AND review.sha = r.sha AND review.n = 1;

CREATE VIEW IF NOT EXISTS run_costs AS
WITH run_sessions AS (
  SELECT repository, issue, run, session_id FROM sessions WHERE issue IS NOT NULL AND run IS NOT NULL
  UNION
  SELECT c.repository, c.issue, c.run, c.session_id
  FROM routine_claims AS c
  JOIN sessions AS s ON s.session_id = c.session_id
  WHERE c.claimed = 1 AND (s.issue IS NULL OR s.run IS NULL)
),
usage AS (
  SELECT
    rs.repository,
    rs.issue,
    rs.run,
    COUNT(DISTINCT rs.session_id) AS sessions,
    SUM(CASE WHEN e.name = 'claude_code.tool_result' THEN 1 ELSE 0 END) AS tool_calls,
    SUM(CASE WHEN e.name = 'claude_code.tool_result' AND e.success = 0 THEN 1 ELSE 0 END) AS tool_failures,
    SUM(CASE WHEN e.name = 'claude_code.api_request' THEN 1 ELSE 0 END) AS api_requests,
    SUM(COALESCE(e.input_tokens, 0)) AS input_tokens,
    SUM(COALESCE(e.output_tokens, 0)) AS output_tokens,
    SUM(COALESCE(e.cache_read_tokens, 0)) AS cache_read_tokens,
    SUM(COALESCE(e.cache_creation_tokens, 0)) AS cache_creation_tokens,
    SUM(COALESCE(e.cost_usd, 0)) AS cost_usd
  FROM run_sessions AS rs
  JOIN otel_events AS e ON e.session_id = rs.session_id
  GROUP BY rs.repository, rs.issue, rs.run
),
models AS (
  SELECT
    rs.repository,
    rs.issue,
    rs.run,
    e.model,
    ROW_NUMBER() OVER (PARTITION BY rs.repository, rs.issue, rs.run ORDER BY COUNT(*) DESC, e.model) AS n
  FROM run_sessions AS rs
  JOIN otel_events AS e ON e.session_id = rs.session_id
  WHERE e.name = 'claude_code.api_request' AND e.model IS NOT NULL
  GROUP BY rs.repository, rs.issue, rs.run, e.model
)
SELECT
  r.repository,
  r.issue,
  r.run,
  r.job,
  r.requested_at,
  r.fired_at,
  r.claimed_at,
  r.ended_at,
  r.end_kind,
  r.outcome,
  r.fire_failures,
  COALESCE(u.sessions, 0) AS sessions,
  COALESCE(u.tool_calls, 0) AS tool_calls,
  COALESCE(u.tool_failures, 0) AS tool_failures,
  COALESCE(u.api_requests, 0) AS api_requests,
  COALESCE(u.input_tokens, 0) AS input_tokens,
  COALESCE(u.output_tokens, 0) AS output_tokens,
  COALESCE(u.cache_read_tokens, 0) AS cache_read_tokens,
  COALESCE(u.cache_creation_tokens, 0) AS cache_creation_tokens,
  ROUND(COALESCE(u.cost_usd, 0), 6) AS cost_usd,
  m.model
FROM runs AS r
LEFT JOIN usage AS u ON u.repository = r.repository AND u.issue = r.issue AND u.run = r.run
LEFT JOIN models AS m ON m.repository = r.repository AND m.issue = r.issue AND m.run = r.run AND m.n = 1;

CREATE VIEW IF NOT EXISTS turn_intervals AS
SELECT
  repository,
  issue,
  to_turn AS turn,
  run,
  at AS from_at,
  LEAD(at) OVER w AS to_at,
  LEAD(at) OVER w - at AS ms,
  reason AS enter_reason,
  LEAD(reason) OVER w AS exit_reason
FROM turn_transitions
WINDOW w AS (PARTITION BY repository, issue ORDER BY at, rowid);

-- 8. 移る間の一意の索引（前の鍵。上の「移る間の一意の索引」。0031_repository_split.sql で消す）
CREATE UNIQUE INDEX IF NOT EXISTS director_inbox_single ON director_inbox (delivery_id);
CREATE UNIQUE INDEX IF NOT EXISTS runs_single ON runs (issue, run);
CREATE UNIQUE INDEX IF NOT EXISTS pull_requests_single ON pull_requests (pr);
CREATE UNIQUE INDEX IF NOT EXISTS pr_revisions_single ON pr_revisions (pr, sha);
CREATE UNIQUE INDEX IF NOT EXISTS slack_notices_single ON slack_notices (id);
CREATE UNIQUE INDEX IF NOT EXISTS rejected_requests_single
  ON rejected_requests (minute, port, method, status, reason, key_kind);
