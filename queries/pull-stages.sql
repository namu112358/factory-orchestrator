-- PR ごとに、作り始めてからマージまでの時間と費用を、段階に分ける（この 14 日に動いた PR。1 行 = PR）
--
-- 何が分かるか:
--   どの段階が長い・高いか。突き返しが何回あり、それで何分延びたか。1 件の中身は queries/pull-timeline.sql で見る。
--
-- 読み方（長い順）:
--   made_by      auto: 自動の回・attended: 人と進めたセッションなど
--   record       all: 費用の記録がある・part: 途中から・none: 無い（*_usd は NULL、時間は GitHub から分かる分だけ）
--   total_s      auto は起動を頼んだ時刻から、attended は AI がはじめに動いた時刻から、マージまで（開いている PR は今まで）。秒
--   *_s          段階ごとの秒。足すと total_s になる。1 つの瞬間は 1 つの段階だけに数え、重なったら上を取る:
--                queue: マージの列 → plan・build・fix: 本人の AI かコマンド（整える回なら plan、はじめの push の前なら build、
--                後なら fix）→ verify: サブエージェントだけ、または push の前の検査 → ci: check（分けた check-* も）・
--                Pullfrog・SonarQube Cloud →
--                wait: どれも動いていない
--   ai_s         上のうち、AI が答えを作っていた秒
--   *_usd        段階ごとの費用（米ドル。Claude Code の見積もり）。verify_usd はサブエージェントの全部
--   ci_stops・pullfrog_stops・sonar_stops
--                突き返された commit の数。local_stops: push の前に手元で止まった回数（自己レビューは除く）
--   lost_s       突き返された push から、次の push までの秒の合計
--   after_merge  マージの後に、戻された・直しの原因と指された数
--
-- 前提:
--   1. push の前の検査の秒数は、push の直前の 3〜60 秒の空きとみなす（local_checks は、記録を始めた後の PR にしか無い）。
--   2. 待ちの理由（人の返事・ほかの仕事）は、記録が無いので分けられない。
--   3. 版・依存の更新・マージの列の PR は除く。
--   4. チェックの名前と、マージの列のラベル（queued）は、このリポジトリのもの。違う名前のリポジトリでは、ci・queue が 0 になる。
--   5. D1 は、UNION でつなぐ SELECT が 6 つ以上の文を断る。足すときは CASE でまとめる。
--   6. SELECT stage … の前までは queries/pull-timeline.sql と同じ文（test/worker/pull-stages.test.ts が確かめる）。
WITH
since(days) AS (VALUES (14)),
now_(t) AS (SELECT CAST(strftime('%s','now') AS INTEGER) * 1000),
-- 対象の PR（版・依存の更新・マージの列の PR は除く）
p AS MATERIALIZED (
  SELECT r.repository AS repo, r.pr, r.issue, r.opened_at, r.merged_at,
    COALESCE(r.merged_at, r.closed_at, now_.t) AS end_at,
    CASE WHEN r.merged_at IS NOT NULL THEN 'merged' WHEN r.closed_at IS NOT NULL THEN 'closed' ELSE 'open' END AS state,
    (r.head_ref GLOB 'claude/issue-[0-9]*' AND EXISTS (
      SELECT 1 FROM routine_claims AS c WHERE c.repository = r.repository AND c.issue = r.issue AND c.claimed = 1
    )) AS auto
  FROM pull_requests AS r, now_, since
  WHERE COALESCE(r.merged_at, r.closed_at, now_.t) > now_.t - since.days * 86400000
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
time_ AS (
  SELECT repo, pr,
    SUM(CASE WHEN stage = 'plan' THEN z - a ELSE 0 END) / 1000 AS plan_s,
    SUM(CASE WHEN stage = 'build' THEN z - a ELSE 0 END) / 1000 AS build_s,
    SUM(CASE WHEN stage IN ('verify', 'hook') THEN z - a ELSE 0 END) / 1000 AS verify_s,
    SUM(CASE WHEN stage = 'fix' THEN z - a ELSE 0 END) / 1000 AS fix_s,
    SUM(CASE WHEN stage = 'ci' THEN z - a ELSE 0 END) / 1000 AS ci_s,
    SUM(CASE WHEN stage = 'queue' THEN z - a ELSE 0 END) / 1000 AS queue_s,
    SUM(CASE WHEN stage = 'wait' THEN z - a ELSE 0 END) / 1000 AS wait_s,
    SUM(CASE WHEN who = 'ai' THEN z - a ELSE 0 END) / 1000 AS ai_s
  FROM seg GROUP BY repo, pr
),
cost AS (
  SELECT e.repo, e.pr,
    SUM(CASE WHEN NOT e.sub AND e.job = 'refine' THEN e.cost_usd ELSE 0 END) AS plan_usd,
    SUM(CASE WHEN NOT e.sub AND e.job <> 'refine' AND e.z - e.d < s.pushed THEN e.cost_usd ELSE 0 END) AS build_usd,
    SUM(CASE WHEN e.sub THEN e.cost_usd ELSE 0 END) AS verify_usd,
    SUM(CASE WHEN NOT e.sub AND e.job <> 'refine' AND e.z - e.d >= s.pushed THEN e.cost_usd ELSE 0 END) AS fix_usd,
    SUM(e.tokens) AS tokens
  FROM ev AS e JOIN span AS s ON s.repo = e.repo AND s.pr = e.pr
  WHERE e.name = 'claude_code.api_request' GROUP BY e.repo, e.pr
),
-- 記録が途中から始まったセッション（PR を作った後に届き始めた・同じセッションの前の PR のときの記録が無い）
part AS (
  SELECT DISTINCT s.repo, s.pr FROM sess AS s
  WHERE s.job = 'attended' AND (SELECT MIN(e.at) FROM otel_events AS e WHERE e.session_id = s.session_id)
    > (SELECT MIN(m.at) FROM session_pulls AS m WHERE m.session_id = s.session_id)
),
stops AS (
  SELECT c.repo, c.pr,
    COUNT(DISTINCT CASE WHEN c.name = 'check' AND c.conclusion = 'failure' THEN c.sha END) AS ci_stops,
    COUNT(DISTINCT CASE WHEN c.name = 'pullfrog-approval' AND c.conclusion = 'failure' THEN c.sha END) AS pullfrog_stops,
    COUNT(DISTINCT CASE WHEN c.name = 'SonarCloud Code Analysis' AND c.conclusion = 'failure' THEN c.sha END) AS sonar_stops
  FROM ci AS c GROUP BY c.repo, c.pr
),
-- 突き返された push から、次の push までの時間
lost AS (
  SELECT u.repo, u.pr, SUM(nx.t - u.t) / 1000 AS lost_s
  FROM push AS u JOIN push AS nx ON nx.repo = u.repo AND nx.pr = u.pr AND nx.n = u.n + 1
  WHERE EXISTS (SELECT 1 FROM ci AS c WHERE c.repo = u.repo AND c.pr = u.pr AND c.sha = u.sha AND c.conclusion = 'failure' AND c.z < nx.t
    AND c.name IN ('check', 'pullfrog-approval', 'SonarCloud Code Analysis'))
  GROUP BY u.repo, u.pr
),
label AS (
  SELECT p.repo, p.pr, t.risk, REPLACE(t.difficulty, 'effort:', '') AS effort,
    ROW_NUMBER() OVER (PARTITION BY p.repo, p.pr ORDER BY t.received_at DESC, t.rowid DESC) AS n
  FROM p JOIN tasks AS t ON t.repository = p.repo AND t.issue = p.issue AND t.received_at <= p.end_at
),
r AS (
  SELECT p.repo, p.pr, COALESCE((SELECT title FROM pull_facts AS m WHERE m.repository = p.repo AND m.pr = p.pr),
      (SELECT MAX(title) FROM session_pulls AS m WHERE m.repository = p.repo AND m.pr = p.pr)) AS title,
    CASE WHEN p.auto THEN 'auto' ELSE 'attended' END AS made_by, p.state, l.risk, l.effort,
    CASE WHEN NOT s.traced THEN 'none' WHEN part.pr IS NOT NULL THEN 'part' ELSE 'all' END AS record,
    s.a AS started_at, p.end_at, (s.z - s.a) / 1000 AS total_s, t.*, c.*,
    (SELECT COUNT(*) FROM push WHERE push.repo = p.repo AND push.pr = p.pr) AS pushes,
    COALESCE(x.ci_stops, 0) AS ci_stops, COALESCE(x.pullfrog_stops, 0) AS pullfrog_stops, COALESCE(x.sonar_stops, 0) AS sonar_stops,
    (SELECT COUNT(*) FROM local_findings AS f WHERE f.repository = p.repo AND f.pr = p.pr AND f.verdict = 'stop' AND f.name <> 'self-review') AS local_stops,
    lost.lost_s,
    (SELECT COUNT(*) FROM pull_outcomes AS o WHERE o.repository = p.repo AND o.pr = p.pr) AS after_merge
  FROM p JOIN span AS s ON s.repo = p.repo AND s.pr = p.pr
  LEFT JOIN time_ AS t ON t.repo = p.repo AND t.pr = p.pr
  LEFT JOIN cost AS c ON c.repo = p.repo AND c.pr = p.pr
  LEFT JOIN part ON part.repo = p.repo AND part.pr = p.pr
  LEFT JOIN stops AS x ON x.repo = p.repo AND x.pr = p.pr
  LEFT JOIN lost ON lost.repo = p.repo AND lost.pr = p.pr
  LEFT JOIN label AS l ON l.repo = p.repo AND l.pr = p.pr AND l.n = 1
)
SELECT repo AS repository, pr, title, made_by, state, risk, effort, record,
  datetime(started_at / 1000, 'unixepoch') AS started_at_utc, datetime(end_at / 1000, 'unixepoch') AS end_at_utc, total_s,
  plan_s, build_s, verify_s, fix_s, ci_s, queue_s, wait_s, ai_s,
  ROUND(plan_usd + build_usd + verify_usd + fix_usd, 4) AS total_usd,
  ROUND(plan_usd, 4) AS plan_usd, ROUND(build_usd, 4) AS build_usd, ROUND(verify_usd, 4) AS verify_usd, ROUND(fix_usd, 4) AS fix_usd,
  tokens, pushes, ci_stops, pullfrog_stops, sonar_stops, local_stops, lost_s, after_merge
FROM r
ORDER BY total_s DESC, repository, pr
