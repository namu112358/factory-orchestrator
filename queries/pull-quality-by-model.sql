-- モデルごとに、自動の回が作った PR が、どれだけ通り、どれだけ突き返されたか（1 行 = リポジトリ・週・本体のモデル・コードを書いた役のモデル・手間の組）
--
-- 何が分かるか:
--   どのモデルに任せてよいか。費用だけでなく、作業の通過率と、レビューの突き返し率で比べる。
--   1 件ごとの中身は queries/pull-ledger.sql・pull-stages.sql、サブエージェントも入れた費用は queries/cost-by-model.sql で見る。
--
-- 比べる前に:
--   1. 率は、必ず分母の列と一緒に読む。件数が少ないうちは、数件の差を実力の差と読まない。0 / 30 件でも、本当の割合は 10% ほどまで
--      ありうる（95% の信頼区間の上の端の目安。3 ÷ 件数）。
--   2. 任せる Issue がモデルごとに偏っていれば、比べられない（難しい Issue だけを任せたモデルは、低く出る）。行を手間で分けるのは
--      そのためで、手間の違う行を 1 つの率に足さない。同じ手間の中の偏り（危険度・触る所）は、この表では分からない。
--   3. 週が違えば、手順・検査・レビュー役も違うことがある。同じ週の行どうしで比べる。
--
-- 読み方（week の新しい順。同じ週はリポジトリ・手間ごとに、PR の多い順）:
--   week         PR を開いた週の始まり（月曜。UTC。'YYYY-MM-DD'）
--   model        その PR を最初に積んだ回の、本体のモデル（費用がいちばん多いもの）。OTel の記録が無ければ NULL
--   code_model   その PR を最初に積んだ回で、コードを書いた役のモデル。軽いモデルに任せた回（docs/jobs/delegate.md）ならそのモデル、
--                役の記録があるのにコードを書く役が動いていない回なら main（本体が書いた）、役の記録が無い回なら NULL（分からない）
--   effort       PR の終わり（開いていれば今）の時点の、Issue の手間のラベル。無ければ NULL
--   prs = merged + closed + open
--                PR の数と、マージした・マージせずに閉じた・まだ開いている内訳
--   first_pass_pct = first_pass / ended_checked
--                一発で通った率。push の後に 1 度も突き返されずにマージした PR ÷ マージしたか閉じた PR（チェックの結果のあるものだけ）
--   prereview_rejected_pct = prereview_rejections / prereview_rounds
--                push の前の突き返し率。レビュー役が差し戻した回数 ÷ レビューした回数
--   stopped_pct = stopped / checked
--                push の後の突き返し率。CI・レビュー・SonarQube Cloud のどれかで突き返された PR ÷ チェックの結果のある PR
--   fix_runs     PR に commit を積んだ、直しの回（fix）の数
--   reverted・caused_fix
--                マージから 14 日の内に、戻された PR・直しの原因と指された PR の数。書き漏れは入らない（docs/design/records.md）
--   settled      マージから 14 日たった PR の数。merged より少なければ、reverted・caused_fix はまだ増えうる
--   cost_usd_median・cost_prs
--                マージした PR 1 件の費用（米ドル。Claude Code の見積もり）の中央値と、費用の分かる PR の数
--   cost_partial_prs
--                マージした PR のうち、その Issue で取られた回に OTel の記録の無いものがある数。その PR の費用は、実際より安いか、出ない
--   lead_minutes_median・lead_prs
--                着手（その PR に積んだ回が、仕事を受け取ったいちばん早い時刻）からマージまでの分の中央値と、時間の分かる PR の数
--   分母が 0 の率と、値のある PR が無い中央値は、0 でなく NULL
--
-- 前提:
--   1. 入れるのは、回の付いた最初の版を積んだ回の仕事が implement か reassess の PR（queries/pull-kpi.sql の unattended と同じ）。人と進めた
--      PR は、直しの回が後で積んでも入らない。版・依存の更新・マージの列の PR は除く。
--   2. 直しの回が別のモデルで動いても、その PR の数は、すべて最初に積んだ回のモデル（model も code_model も）に入る。
--   3. 本体のモデルを選ぶとき、サブエージェント（属性の名前に agent_id がある）の費用は数えない。回との結び方は、ビュー run_costs の
--      run_sessions と同じ。
--   4. push の後の突き返しは、queries/pull-stages.sql の ci_stops・pullfrog_stops・sonar_stops と同じ数え方。チェックの名前は、このリポジトリの
--      もの。違う名前のリポジトリでは結果が 1 つも無いことになり、率は NULL になる。人のレビューの差し戻しは入らない。
--   5. push の前のレビューの回数は、受けた /done の prereview から足す。PR に積まずに終えた回（3 回続けて差し戻された回など）は、同じ Issue で
--      次に積まれた PR、無ければ直前の PR に入れる。どの PR も無い Issue の分は、どの行にも出ない。
--   6. 費用は、queries/pull-ledger.sql の自動の回の分と同じ（Issue のすべての回を足し、同じ Issue からマージした PR で等分する。
--      サブエージェントも入る）。人のセッションの費用は、結び付けに推定が入るので足さない。そのため、台帳の cost_from が both の PR では、
--      台帳の cost_usd より小さい。マージせずに終わった Issue の費用は出ないので、失敗の多いモデルは安く見えることがある。
--   7. コードを書く役は、種類の名前（factory-code）で見分ける。種類を general-purpose で呼んだ回は、ほかの頼みごとと見分けられず、任せて
--      いても main に入る。
--   8. 軽いモデルが途中で止まり、本体が引き取った PR も、code_model は軽いモデルになる。引き取ったかは、PR の本文の「実装:」の行で見る。
--   9. 役の記録があるかは、役かコマンドの記録（local_activities）が 1 行でも回と結べることで見る。残らない場合は queries/cost-by-model.sql の
--      前提にある。
WITH
span(ms) AS (VALUES (14 * 86400000)),
now_(t) AS (SELECT CAST(strftime('%s', 'now') AS INTEGER) * 1000),
pushed AS MATERIALIZED (
  SELECT v.repository, v.pr, v.issue, v.run, r.job, r.claimed_at, MIN(v.seq) AS seq, MIN(v.first_seen_at) AS at
  FROM pr_revisions AS v
  LEFT JOIN runs AS r ON r.repository = v.repository AND r.issue = v.issue AND r.run = v.run
  WHERE v.run IS NOT NULL
  GROUP BY v.repository, v.pr, v.issue, v.run, r.job, r.claimed_at
),
makers AS (
  SELECT *, ROW_NUMBER() OVER (PARTITION BY repository, pr ORDER BY seq) AS n FROM pushed
),
target AS MATERIALIZED (
  SELECT p.repository, p.pr, p.opened_at, p.merged_at, m.issue AS run_issue, m.run,
    CASE WHEN p.merged_at IS NOT NULL THEN 'merged' WHEN p.closed_at IS NOT NULL THEN 'closed' ELSE 'open' END AS state,
    (SELECT REPLACE(t.difficulty, 'effort:', '') FROM tasks AS t
     WHERE t.repository = p.repository AND t.issue = p.issue AND t.received_at <= COALESCE(p.merged_at, p.closed_at, now_.t)
     ORDER BY t.received_at DESC, t.rowid DESC LIMIT 1) AS effort
  FROM pull_requests AS p
  JOIN now_
  JOIN makers AS m ON m.repository = p.repository AND m.pr = p.pr AND m.n = 1
  WHERE m.job IN ('implement', 'reassess')
    AND COALESCE(p.head_ref, '') NOT LIKE 'release-please--%'
    AND COALESCE(p.head_ref, '') NOT LIKE 'mergify/%'
    AND COALESCE(p.head_ref, '') NOT LIKE 'dependabot/%'
),
linked AS (
  SELECT repository, issue, run, session_id FROM sessions WHERE issue IS NOT NULL AND run IS NOT NULL
  UNION
  SELECT c.repository, c.issue, c.run, c.session_id
  FROM routine_claims AS c
  JOIN sessions AS s ON s.session_id = c.session_id
  WHERE c.claimed = 1 AND (s.issue IS NULL OR s.run IS NULL)
),
models AS (
  SELECT t.repository, t.pr, e.model,
    ROW_NUMBER() OVER (PARTITION BY t.repository, t.pr ORDER BY SUM(COALESCE(e.cost_usd, 0)) DESC, e.model) AS n
  FROM target AS t
  JOIN linked AS l ON l.repository = t.repository AND l.issue = t.run_issue AND l.run = t.run
  JOIN otel_events AS e ON e.session_id = l.session_id
  WHERE e.name = 'claude_code.api_request' AND e.model IS NOT NULL AND INSTR(e.attribute_keys, '"agent_id"') = 0
  GROUP BY t.repository, t.pr, e.model
),
-- 役の記録がある PR だけの行。コードを書く役が動いていれば、そのモデルを先にする
writers AS (
  SELECT t.repository, t.pr, CASE WHEN a.word = 'code' THEN e.model ELSE 'main' END AS code_model,
    ROW_NUMBER() OVER (PARTITION BY t.repository, t.pr ORDER BY a.word = 'code' DESC, SUM(COALESCE(e.cost_usd, 0)) DESC, e.model) AS n
  FROM target AS t
  JOIN linked AS l ON l.repository = t.repository AND l.issue = t.run_issue AND l.run = t.run
  JOIN otel_events AS e ON e.session_id = l.session_id
  JOIN local_activities AS a ON a.repository = t.repository
    AND a.kind = CASE e.name WHEN 'claude_code.api_request' THEN 'agent' ELSE 'bash' END
    AND a.id = json_extract(e.attributes, CASE e.name WHEN 'claude_code.api_request' THEN '$.agent_id' ELSE '$.tool_use_id' END)
  WHERE e.name IN ('claude_code.api_request', 'claude_code.tool_result')
  GROUP BY t.repository, t.pr, a.word = 'code', e.model
),
work AS (
  SELECT repository, pr, SUM(COALESCE(job = 'fix', 0)) AS fix_runs, MIN(claimed_at) AS claimed_at
  FROM pushed GROUP BY repository, pr
),
checks AS (
  SELECT t.repository, t.pr, MAX(c.conclusion = 'failure') AS stopped
  FROM target AS t
  JOIN check_results AS c ON c.repository = t.repository AND c.pr = t.pr
  WHERE c.name IN ('check', 'pullfrog-approval', 'SonarCloud Code Analysis')
    AND c.conclusion IS NOT NULL AND c.started_at IS NOT NULL AND c.completed_at IS NOT NULL
  GROUP BY t.repository, t.pr
),
-- 積んだ回ならその PR、積まずに終えた回なら次に積まれた PR、無ければ直前の PR
reviewed AS (
  SELECT d.repository, d.prereview_rounds AS rounds, d.prereview_rejections AS rejections,
    (SELECT u.pr FROM pushed AS u WHERE u.repository = d.repository AND u.issue = d.issue
     ORDER BY u.run < d.run, ABS(u.run - d.run), u.at, u.pr LIMIT 1) AS pr
  FROM routine_dones AS d
  WHERE d.result = 'accepted' AND d.prereview_rounds IS NOT NULL AND d.prereview_rejections IS NOT NULL
),
prereviews AS (
  SELECT repository, pr, SUM(rounds) AS rounds, SUM(rejections) AS rejections FROM reviewed GROUP BY repository, pr
),
issue_costs AS (
  SELECT repository, issue,
    SUM(CASE WHEN api_requests > 0 THEN cost_usd END) AS cost_usd,
    SUM(claimed_at IS NOT NULL AND api_requests = 0) AS missing_runs
  FROM run_costs GROUP BY repository, issue
),
-- 等分する数は、台帳と同じく、版の PR のほかのマージした PR の全部
costs AS (
  SELECT m.repository, m.pr, c.missing_runs, c.cost_usd / COUNT(*) OVER (PARTITION BY m.repository, m.issue) AS cost_usd
  FROM pull_requests AS m
  JOIN issue_costs AS c ON c.repository = m.repository AND c.issue = m.issue
  WHERE m.merged_at IS NOT NULL AND COALESCE(m.head_ref, '') NOT LIKE 'release-please--%'
),
after_merge AS (
  SELECT t.repository, t.pr, MAX(o.kind = 'reverted') AS reverted, MAX(o.kind = 'caused-fix') AS caused_fix
  FROM target AS t
  JOIN span
  JOIN pull_outcomes AS o ON o.repository = t.repository AND o.pr = t.pr AND o.at <= t.merged_at + span.ms
  GROUP BY t.repository, t.pr
),
facts AS (
  SELECT t.repository, date(t.opened_at / 1000, 'unixepoch', 'weekday 0', '-6 days') AS week, m.model, b.code_model, t.effort, t.state,
    k.stopped, w.fix_runs, r.rounds, r.rejections, o.reverted, o.caused_fix,
    t.merged_at + span.ms <= now_.t AS settled, c.cost_usd, c.missing_runs,
    MAX(0, t.merged_at - w.claimed_at) / 60000.0 AS lead_minutes
  FROM target AS t
  JOIN span
  JOIN now_
  JOIN work AS w ON w.repository = t.repository AND w.pr = t.pr
  LEFT JOIN models AS m ON m.repository = t.repository AND m.pr = t.pr AND m.n = 1
  LEFT JOIN writers AS b ON b.repository = t.repository AND b.pr = t.pr AND b.n = 1
  LEFT JOIN checks AS k ON k.repository = t.repository AND k.pr = t.pr
  LEFT JOIN prereviews AS r ON r.repository = t.repository AND r.pr = t.pr
  LEFT JOIN costs AS c ON c.repository = t.repository AND c.pr = t.pr
  LEFT JOIN after_merge AS o ON o.repository = t.repository AND o.pr = t.pr
),
-- 中央値のための順番。値の無い PR は後ろに置き、数に入れない
ranked AS (
  SELECT *,
    ROW_NUMBER() OVER (PARTITION BY repository, week, model, code_model, effort ORDER BY cost_usd IS NULL, cost_usd) AS cost_n,
    COUNT(cost_usd) OVER (PARTITION BY repository, week, model, code_model, effort) AS cost_prs,
    ROW_NUMBER() OVER (PARTITION BY repository, week, model, code_model, effort ORDER BY lead_minutes IS NULL, lead_minutes) AS lead_n,
    COUNT(lead_minutes) OVER (PARTITION BY repository, week, model, code_model, effort) AS lead_prs
  FROM facts
),
totals AS (
  SELECT repository, week, model, code_model, effort,
    COUNT(*) AS prs,
    SUM(state = 'merged') AS merged,
    SUM(state = 'closed') AS closed,
    SUM(state = 'open') AS open,
    SUM(state = 'merged' AND COALESCE(stopped = 0, 0)) AS first_pass,
    SUM(state <> 'open' AND stopped IS NOT NULL) AS ended_checked,
    SUM(COALESCE(rejections, 0)) AS prereview_rejections,
    SUM(COALESCE(rounds, 0)) AS prereview_rounds,
    SUM(COALESCE(stopped, 0)) AS stopped,
    COUNT(stopped) AS checked,
    SUM(fix_runs) AS fix_runs,
    SUM(COALESCE(reverted, 0)) AS reverted,
    SUM(COALESCE(caused_fix, 0)) AS caused_fix,
    SUM(COALESCE(settled, 0)) AS settled,
    AVG(CASE WHEN cost_n IN ((cost_prs + 1) / 2, (cost_prs + 2) / 2) THEN cost_usd END) AS cost_usd_median,
    MAX(cost_prs) AS cost_prs,
    SUM(COALESCE(missing_runs > 0, 0)) AS cost_partial_prs,
    AVG(CASE WHEN lead_n IN ((lead_prs + 1) / 2, (lead_prs + 2) / 2) THEN lead_minutes END) AS lead_minutes_median,
    MAX(lead_prs) AS lead_prs
  FROM ranked
  GROUP BY repository, week, model, code_model, effort
)
SELECT repository, week, model, code_model, effort, prs, merged, closed, open,
  first_pass, ended_checked, ROUND(100.0 * first_pass / NULLIF(ended_checked, 0), 1) AS first_pass_pct,
  prereview_rejections, prereview_rounds,
  ROUND(100.0 * prereview_rejections / NULLIF(prereview_rounds, 0), 1) AS prereview_rejected_pct,
  stopped, checked, ROUND(100.0 * stopped / NULLIF(checked, 0), 1) AS stopped_pct,
  fix_runs, reverted, caused_fix, settled,
  ROUND(cost_usd_median, 6) AS cost_usd_median, cost_prs, cost_partial_prs,
  ROUND(lead_minutes_median, 1) AS lead_minutes_median, lead_prs
FROM totals
ORDER BY week DESC, repository, effort, prs DESC, model, code_model
