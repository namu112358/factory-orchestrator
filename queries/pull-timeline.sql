-- 1 つの PR の中で、いつ何が起きたかを時刻の順に並べる（1 行 = 出来事。見る PR は、はじめの target に書く）
--
-- 何が分かるか:
--   どの段階の、どの出来事に時間と費用がかかったか。PR を選ぶのは queries/pull-stages.sql。
--
-- 読み方（始まりの順）:
--   lane     stage: 段階（分け方は queries/pull-stages.sql）・ai: 本人の AI の応答・tool: コマンド（1 秒より短いものと、
--            サブエージェントを呼んだものは除く）・sub: サブエージェント・ci・pullfrog・sonar: チェック・mark: push
--   what     段階・道具・チェックの名前。段階の hook は push の前の検査で、pull-stages.sql では verify に入る。
--            役とコマンドの種類の記録（local_activities）がある PR では、sub は役（review・verify・classify・code・other）、
--            tool の Bash は「Bash:種類」（test・check・deps・git・other）。記録と結べない分は「不明」（other は、一覧に無いと分かったもの）。
--            記録が 1 行も無い PR では、sub の review は push の前のレビュー役、verify はほかの確かめで、Bash は Bash のまま
--   start_s・end_s
--            始めてからの秒
--   usd      費用（米ドル）。ai と sub だけ
--   note     fail: 失敗・突き返し。shared: 同時に動いたサブエージェントと、費用を等分した
--
-- 役とコマンドの種類の記録が残らない場合（記録のある PR では「不明」になる）:
--   1. フックの動かない回と、PR のできない回。
--   2. ブランチを作る前に動かしたもの。
--   3. コマンドは、PR のコメントに載る新しい 300 件より古い分。
--   4. Claude Code が中で使う、種類の無いサブエージェント。
-- サブエージェントの中で動いたコマンドは、sub の行の時間に入り、tool の行には出ない。
--
-- ほかの前提は queries/pull-stages.sql と同じ。
WITH
target(repo, pr) AS (VALUES ('namu112358/factory-orchestrator', 1098)),
now_(t) AS (SELECT CAST(strftime('%s','now') AS INTEGER) * 1000),
-- 対象の PR（版・依存の更新・マージの列の PR は除く）
p AS MATERIALIZED (
  SELECT r.repository AS repo, r.pr, r.issue, r.opened_at, r.merged_at,
    COALESCE(r.merged_at, r.closed_at, now_.t) AS end_at,
    CASE WHEN r.merged_at IS NOT NULL THEN 'merged' WHEN r.closed_at IS NOT NULL THEN 'closed' ELSE 'open' END AS state,
    (r.head_ref GLOB 'claude/issue-[0-9]*' AND EXISTS (
      SELECT 1 FROM routine_claims AS c WHERE c.repository = r.repository AND c.issue = r.issue AND c.claimed = 1
    )) AS auto
  FROM pull_requests AS r, now_, target
  WHERE r.repository = target.repo AND r.pr = target.pr
    AND r.opened_at IS NOT NULL
    AND COALESCE(r.head_ref, '') NOT LIKE 'release-please--%'
    AND COALESCE(r.head_ref, '') NOT LIKE 'mergify/%'
    AND COALESCE(r.head_ref, '') NOT LIKE 'dependabot/%'
),
run_ AS MATERIALIZED (
  SELECT p.repo, p.pr, r.run, r.job, r.requested_at
  FROM p JOIN runs AS r ON r.repository = p.repo AND r.issue = p.issue AND r.requested_at < p.end_at
  WHERE p.auto
),
-- 人と進めるセッションを、伝えた作業（session_works）で区切る。1 度も伝えていなければ、全体で 1 つ
work AS (
  SELECT session_id, pr, repository AS repo,
    CASE WHEN LAG(at) OVER w IS NULL THEN 0 ELSE at END AS lo, LEAD(at, 1, 9e15) OVER w AS hi
  FROM session_works WINDOW w AS (PARTITION BY session_id ORDER BY at)
  UNION ALL
  SELECT DISTINCT session_id, NULL, NULL, 0, 9e15 FROM session_pulls
  WHERE session_id NOT IN (SELECT session_id FROM session_works)
),
-- 作業の中では、PR を作った時刻で分ける（前の PR を作った後は、次の PR の分。最後の PR は作業の終わりまで）
made AS (
  SELECT m.repository AS repo, m.session_id, m.pr, m.at, w.hi AS work_hi,
    COALESCE(LAG(m.at) OVER o, w.lo) AS lo, LEAD(m.at) OVER o AS nx
  FROM work AS w JOIN session_pulls AS m ON m.session_id = w.session_id AND m.at >= w.lo AND m.at < w.hi
  WHERE w.pr IS NULL
  WINDOW o AS (PARTITION BY m.session_id, w.lo ORDER BY m.at)
),
-- どの時刻がどの PR のためか。session_request_links（migrations/20270101113730_otel_totals.sql）の pr と同じ決め方
share AS (
  SELECT repo, session_id, pr, lo, CASE WHEN nx IS NULL THEN work_hi ELSE at END AS hi FROM made
  UNION ALL
  SELECT repo, session_id, pr, lo, hi FROM work WHERE pr IS NOT NULL
  UNION ALL
  -- PR を作らなかった作業（調査など）は、後の作業で次に作った PR の分
  SELECT m.repository, w.session_id, m.pr, w.lo, w.hi
  FROM work AS w JOIN session_pulls AS m ON m.session_id = w.session_id
    AND m.at = (SELECT MIN(n.at) FROM session_pulls AS n WHERE n.session_id = w.session_id AND n.at >= w.hi)
  WHERE w.pr IS NULL
    AND NOT EXISTS (SELECT 1 FROM session_pulls AS n WHERE n.session_id = w.session_id AND n.at >= w.lo AND n.at < w.hi)
),
sess AS MATERIALIZED (
  SELECT r.repo, r.pr, c.session_id, r.job, 0 AS lo, p.end_at AS hi
  FROM run_ AS r
  JOIN p ON p.repo = r.repo AND p.pr = r.pr
  JOIN routine_claims AS c ON c.repository = r.repo AND c.issue = p.issue AND c.run = r.run AND c.claimed = 1
  WHERE c.session_id IS NOT NULL
  UNION
  SELECT p.repo, p.pr, m.session_id, 'attended', m.lo, MIN(m.hi, p.end_at)
  FROM p JOIN share AS m ON m.repo = p.repo AND m.pr = p.pr
  WHERE NOT p.auto
),
-- at は終わりの時刻。サブエージェントの中の出来事は、属性の名前に agent_id がある
ev AS MATERIALIZED (
  SELECT s.repo, s.pr, s.job, e.session_id, e.at AS z, e.name, e.tool_name, e.success, e.cost_usd,
    COALESCE(e.input_tokens, 0) + COALESCE(e.output_tokens, 0) + COALESCE(e.cache_read_tokens, 0) + COALESCE(e.cache_creation_tokens, 0) AS tokens,
    CAST(COALESCE(e.duration_ms, json_extract(e.attributes, '$.duration_ms'), 0) AS INTEGER) AS d,
    INSTR(e.attribute_keys, '"agent_id"') > 0 AND e.name <> 'claude_code.subagent_completed' AS sub,
    -- local_activities と結ぶ ID（使うのは pull-timeline.sql だけ）
    json_extract(e.attributes, CASE e.name WHEN 'claude_code.subagent_completed' THEN '$.agent_id' ELSE '$.tool_use_id' END) AS activity_id
  FROM sess AS s JOIN otel_events AS e ON e.session_id = s.session_id AND e.at > s.lo AND e.at <= s.hi
  WHERE e.name IN ('claude_code.api_request', 'claude_code.tool_result', 'claude_code.subagent_completed', 'claude_code.compaction')
),
push AS MATERIALIZED (
  SELECT p.repo, p.pr, v.sha, v.first_seen_at AS t, ROW_NUMBER() OVER (PARTITION BY p.repo, p.pr ORDER BY v.first_seen_at) AS n
  FROM p JOIN pr_revisions AS v ON v.repository = p.repo AND v.pr = p.pr
),
ci AS MATERIALIZED (
  SELECT p.repo, p.pr, c.sha, c.name, c.conclusion, c.started_at AS a, MIN(c.completed_at, p.end_at) AS z
  FROM p JOIN check_results AS c ON c.repository = p.repo AND c.pr = p.pr
  WHERE (c.name IN ('check', 'sonar', 'SonarCloud Code Analysis', 'pullfrog', 'pullfrog-approval') OR c.name GLOB 'check-*')
    AND c.started_at IS NOT NULL AND c.completed_at IS NOT NULL
),
-- マージの列に最後に入った時刻
queue AS MATERIALIZED (
  SELECT p.repo, p.pr, MAX(g.received_at) AS a, p.merged_at AS z
  FROM p JOIN github_events AS g ON g.repository = p.repo AND g.pr = p.pr
  WHERE p.merged_at IS NOT NULL AND g.label = 'queued' AND g.action = 'labeled' AND g.received_at <= p.merged_at
  GROUP BY p.repo, p.pr
),
span AS MATERIALIZED (
  SELECT p.repo, p.pr, p.end_at AS z,
    CASE WHEN p.auto THEN COALESCE((SELECT MIN(requested_at) FROM run_ AS r WHERE r.repo = p.repo AND r.pr = p.pr), p.opened_at)
      ELSE MIN(p.opened_at, COALESCE((SELECT MIN(e.z - e.d) FROM ev AS e WHERE e.repo = p.repo AND e.pr = p.pr), p.opened_at)) END AS a,
    COALESCE((SELECT MIN(t) FROM push WHERE push.repo = p.repo AND push.pr = p.pr), p.end_at) AS pushed,
    EXISTS (SELECT 1 FROM ev AS e WHERE e.repo = p.repo AND e.pr = p.pr AND e.name = 'claude_code.api_request') AS traced
  FROM p
),
-- 何かが動いていた区間
iv AS (
  SELECT repo, pr, CASE name WHEN 'claude_code.subagent_completed' THEN 'sub' WHEN 'claude_code.tool_result' THEN 'tool' ELSE 'main' END AS k,
    z - d AS a, z FROM ev WHERE NOT sub
  UNION ALL SELECT repo, pr, 'plan', MIN(z - d), MAX(z) FROM ev WHERE job = 'refine' GROUP BY repo, pr, session_id
  UNION ALL SELECT repo, pr, 'ci', a, z FROM ci WHERE name <> 'pullfrog-approval'
  UNION ALL SELECT repo, pr, 'queue', a, z FROM queue
),
edge AS (
  SELECT i.repo, i.pr, i.k, MAX(i.a, s.a) AS t, 1 AS n FROM iv AS i JOIN span AS s ON s.repo = i.repo AND s.pr = i.pr WHERE i.z > s.a AND i.a < s.z
  UNION ALL
  SELECT i.repo, i.pr, i.k, MIN(i.z, s.z), -1 FROM iv AS i JOIN span AS s ON s.repo = i.repo AND s.pr = i.pr WHERE i.z > s.a AND i.a < s.z
  UNION ALL SELECT repo, pr, '', a, 0 FROM span
  UNION ALL SELECT repo, pr, '', z, 0 FROM span
  UNION ALL SELECT push.repo, push.pr, '', push.t, 0 FROM push JOIN span AS s ON s.repo = push.repo AND s.pr = push.pr WHERE push.t BETWEEN s.a AND s.z
),
level AS (
  SELECT repo, pr, t,
    SUM(SUM(CASE WHEN k = 'main' THEN n ELSE 0 END)) OVER w AS main,
    SUM(SUM(CASE WHEN k = 'tool' THEN n ELSE 0 END)) OVER w AS tool,
    SUM(SUM(CASE WHEN k = 'sub' THEN n ELSE 0 END)) OVER w AS sub,
    SUM(SUM(CASE WHEN k = 'plan' THEN n ELSE 0 END)) OVER w AS plan,
    SUM(SUM(CASE WHEN k = 'ci' THEN n ELSE 0 END)) OVER w AS ci,
    SUM(SUM(CASE WHEN k = 'queue' THEN n ELSE 0 END)) OVER w AS queue,
    LEAD(t) OVER w AS z
  FROM edge GROUP BY repo, pr, t
  WINDOW w AS (PARTITION BY repo, pr ORDER BY t)
),
-- 1 つの瞬間は、1 つの段階だけに数える
seg AS MATERIALIZED (
  SELECT l.repo, l.pr, l.t AS a, l.z,
    CASE
      WHEN l.queue > 0 THEN 'queue'
      WHEN l.main > 0 OR (l.tool > 0 AND l.sub = 0) THEN
        CASE WHEN l.plan > 0 THEN 'plan' WHEN l.t < s.pushed THEN 'build' ELSE 'fix' END
      WHEN l.sub > 0 THEN 'verify'
      -- 何も動いていない 3〜60 秒のすぐ後に push がある: push の前の検査（フック）の時間とみなす
      WHEN s.traced AND l.z - l.t BETWEEN 3000 AND 60000 AND EXISTS (
        SELECT 1 FROM push WHERE push.repo = l.repo AND push.pr = l.pr AND push.t BETWEEN l.z AND l.z + 8000
      ) THEN 'hook'
      WHEN l.ci > 0 THEN 'ci'
      WHEN s.traced AND l.z - l.t < 3000 THEN CASE WHEN l.plan > 0 THEN 'plan' WHEN l.t < s.pushed THEN 'build' ELSE 'fix' END
      ELSE 'wait'
    END AS stage,
    CASE WHEN l.main > 0 THEN 'ai' WHEN l.sub > 0 THEN 'ai' WHEN l.tool > 0 THEN 'machine' ELSE '' END AS who
  FROM level AS l JOIN span AS s ON s.repo = l.repo AND s.pr = l.pr
  WHERE l.z > l.t
),
-- 役とコマンドの種類の記録がある PR か。local_activities の pr は最初に届いた PR だけなので、
-- 同じセッションの 2 本め以降の PR は、ID が結べることで見分ける
recorded AS MATERIALIZED (
  SELECT EXISTS (SELECT 1 FROM p JOIN local_activities AS l ON l.repository = p.repo AND l.pr = p.pr)
    OR EXISTS (SELECT 1 FROM ev AS e JOIN local_activities AS l ON l.repository = e.repo AND l.id = e.activity_id
      AND l.kind = CASE e.name WHEN 'claude_code.subagent_completed' THEN 'agent' ELSE 'bash' END) AS yes
),
sub_ AS (
  SELECT e.repo, e.pr, e.job, e.session_id, e.z - e.d AS a, e.z,
    (SELECT l.word FROM local_activities AS l WHERE l.repository = e.repo AND l.kind = 'agent' AND l.id = e.activity_id) AS word,
    (SELECT f.verdict FROM local_findings AS f WHERE f.repository = e.repo AND f.pr = e.pr AND f.kind = 'review' AND f.name <> 'self-review' AND ABS(f.at - e.z) < 4000 LIMIT 1) AS verdict,
    ROW_NUMBER() OVER (PARTITION BY e.session_id ORDER BY e.z - e.d, e.z) AS n
  FROM ev AS e WHERE e.name = 'claude_code.subagent_completed'
),
-- サブエージェントの費用は、動いていた時刻で結ぶ。同時に動いた分は、どちらのものか分からないので等分する
sub_cost AS (
  SELECT session_id, n, SUM(cost_usd / many) AS usd, MAX(many) AS many FROM (
    SELECT b.session_id, b.n, e.cost_usd, COUNT(*) OVER (PARTITION BY e.session_id, e.z, e.cost_usd, b.repo, b.pr) AS many
    FROM sub_ AS b JOIN ev AS e ON e.session_id = b.session_id AND e.repo = b.repo AND e.pr = b.pr AND e.sub AND e.name = 'claude_code.api_request'
      AND e.z BETWEEN b.a - 1500 AND b.z + 1500
  ) GROUP BY session_id, n
),
-- 続いた同じ段階を 1 行にまとめる
run_of_stage AS (
  SELECT stage, MIN(a) AS a, MAX(z) AS z
  FROM (SELECT seg.*, ROW_NUMBER() OVER (ORDER BY a) - ROW_NUMBER() OVER (PARTITION BY stage ORDER BY a) AS g FROM seg)
  GROUP BY stage, g
),
bar AS (
  SELECT 'stage' AS lane, stage AS what, a, z, NULL AS usd, NULL AS note FROM run_of_stage
  UNION ALL SELECT CASE name WHEN 'claude_code.tool_result' THEN 'tool' ELSE 'ai' END,
      CASE name WHEN 'claude_code.tool_result' THEN
          CASE WHEN tool_name = 'Bash' AND recorded.yes THEN 'Bash:' || COALESCE(
            (SELECT l.word FROM local_activities AS l WHERE l.repository = ev.repo AND l.kind = 'bash' AND l.id = ev.activity_id), '不明')
          ELSE tool_name END
        WHEN 'claude_code.compaction' THEN 'compaction' ELSE 'request' END,
      z - d, z, cost_usd, CASE WHEN success = 0 THEN 'fail' END
    FROM ev, recorded WHERE NOT sub AND name <> 'claude_code.subagent_completed' AND (name <> 'claude_code.tool_result' OR (tool_name <> 'Agent' AND d >= 1000))
  UNION ALL SELECT 'sub', CASE WHEN recorded.yes THEN COALESCE(b.word, '不明') WHEN b.verdict IS NOT NULL OR (b.job IN ('implement', 'fix') AND b.n = 1) THEN 'review' ELSE 'verify' END, b.a, b.z, c.usd,
      CASE WHEN b.verdict = 'stop' THEN 'fail' WHEN c.many > 1 THEN 'shared' END
    FROM sub_ AS b JOIN recorded LEFT JOIN sub_cost AS c ON c.session_id = b.session_id AND c.n = b.n
  UNION ALL SELECT CASE WHEN name = 'check' OR name GLOB 'check-*' THEN 'ci' WHEN name = 'pullfrog' THEN 'pullfrog' ELSE 'sonar' END, name, a, z, NULL,
      CASE WHEN conclusion = 'failure' OR (name = 'pullfrog' AND EXISTS (SELECT 1 FROM ci AS x WHERE x.sha = ci.sha AND x.name = 'pullfrog-approval' AND x.conclusion = 'failure')) THEN 'fail' END
    FROM ci WHERE name <> 'pullfrog-approval'
  UNION ALL SELECT 'mark', 'push ' || n, t, t, NULL, NULL FROM push
)
SELECT lane, what, datetime(b.a / 1000, 'unixepoch') AS start_utc,
  ROUND((b.a - s.a) / 1000.0, 1) AS start_s, ROUND((MIN(b.z, s.z) - s.a) / 1000.0, 1) AS end_s,
  ROUND(usd, 4) AS usd, note
FROM bar AS b JOIN span AS s ON b.z >= s.a AND b.a <= s.z
ORDER BY b.a, b.z, lane
