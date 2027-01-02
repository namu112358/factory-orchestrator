-- 回ごとに、本体とサブエージェントが、どのモデルでいくら使ったか
--
-- 何が分かるか:
--   手順（docs/jobs/）で指定したモデルのサブエージェントが、実際の回で動いたか。その費用と、本体の費用。
--
-- 読み方（列は repository・issue・run・job・role・agent・work_role・model・api_requests・output_tokens・cost_usd）:
--   role は、本体なら main、サブエージェントならその名前（利用者が定義したものは、送る側が custom に伏せる）。
--   agent は、サブエージェント 1 体ごとの ID（本体は空）。同じ名前・同じモデルで動く役（書く役と確かめる役など）は、これで分かれる。
--   work_role は、何の役で動いたか（review・verify・classify・code・other。本体は main）。役ごとに足すと、軽いモデルで足りる役を比べられる。
--   役とコマンドの種類の記録（local_activities）と 1 行も結べない回のサブエージェントは空、結べる行のある回で結べない分は「不明」
--   （other は、一覧に無い種類だと分かったもの）。
--   並びは Issue の新しい順、回、費用の高い順。
--
-- 前提:
--   1. サブエージェントの名前が届くのは 2026-12-27 18:06 UTC から。それより前の記録は、サブエージェントの分も main に入る。
--   2. 回との結び方は、ビュー run_costs の run_sessions と同じ。
--   3. main には、題を付けるなど、Claude Code が裏で使う小さいモデルの分も入る。
--   4. cost_usd は Claude Code が見積もった値で、請求の額とは違うことがある。
--   5. 役の記録が残らないのは、フックの動かない回、PR のできない回、ブランチを作る前に動かしたもの、Claude Code が中で使う種類の無い
--      サブエージェント。コマンドの記録は、PR のコメントに載る新しい 300 件より古い分も残らない（役の行はすべて残る）。
WITH linked AS (
  SELECT repository, issue, run, session_id FROM sessions WHERE issue IS NOT NULL AND run IS NOT NULL
  UNION
  SELECT c.repository, c.issue, c.run, c.session_id
  FROM routine_claims AS c
  JOIN sessions AS s ON s.session_id = c.session_id
  WHERE c.claimed = 1 AND (s.issue IS NULL OR s.run IS NULL)
),
-- 道具の結果（tool_result）は、回に記録があるかを見るためだけに読み、数と費用には入れない
parts AS (
  SELECT
    r.repository, r.issue, r.run, r.job,
    COALESCE(e.agent_name, 'main') AS role,
    e.agent_id AS agent,
    e.model,
    SUM(e.events) FILTER (WHERE e.name = 'claude_code.api_request') AS api_requests,
    SUM(COALESCE(e.output_tokens, 0)) FILTER (WHERE e.name = 'claude_code.api_request') AS output_tokens,
    SUM(COALESCE(e.cost_usd, 0)) FILTER (WHERE e.name = 'claude_code.api_request') AS cost_usd,
    MAX(a.word) FILTER (WHERE a.kind = 'agent') AS word,
    -- 合計に入れた道具の結果は ID が残らないので、結べたリポジトリの一覧で見る
    COUNT(a.id) + COALESCE(SUM(INSTR(e.recorded_in, json_quote(r.repository)) > 0), 0) AS recorded
  FROM runs AS r
  JOIN linked AS l ON l.repository = r.repository AND l.issue = r.issue AND l.run = r.run
  JOIN otel_costs AS e ON e.session_id = l.session_id
  LEFT JOIN local_activities AS a ON a.repository = r.repository
    AND a.kind = CASE e.name WHEN 'claude_code.api_request' THEN 'agent' ELSE 'bash' END
    AND a.id = CASE e.name WHEN 'claude_code.api_request' THEN e.agent_id ELSE e.tool_use_id END
  WHERE e.name IN ('claude_code.api_request', 'claude_code.tool_result')
  GROUP BY r.repository, r.issue, r.run, r.job, role, agent, e.model
),
marked AS (
  SELECT parts.*, SUM(recorded) OVER (PARTITION BY repository, issue, run) > 0 AS run_recorded FROM parts
)
SELECT
  repository,
  issue,
  run,
  job,
  role,
  agent,
  CASE WHEN agent IS NULL THEN 'main' WHEN word IS NOT NULL THEN word WHEN run_recorded THEN '不明' END AS work_role,
  model,
  api_requests,
  output_tokens,
  ROUND(cost_usd, 6) AS cost_usd
FROM marked
WHERE api_requests > 0
ORDER BY repository, issue DESC, run, marked.cost_usd DESC
