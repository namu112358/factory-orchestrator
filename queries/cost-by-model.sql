-- 回ごとに、本体とサブエージェントが、どのモデルでいくら使ったか
--
-- 何が分かるか:
--   手順（docs/jobs/）で指定したモデルのサブエージェントが、実際の回で動いたか。その費用と、本体の費用。
--
-- 読み方（列は repository・issue・run・job・role・agent・model・api_requests・output_tokens・cost_usd）:
--   role は、本体なら main、サブエージェントならその名前（利用者が定義したものは、送る側が custom に伏せる）。
--   agent は、サブエージェント 1 体ごとの ID（本体は空）。同じ名前・同じモデルで動く役（書く役と確かめる役など）は、これで分かれる。
--   並びは Issue の新しい順、回、費用の高い順。
--
-- 前提:
--   1. サブエージェントの名前が届くのは 2026-12-27 18:06 UTC から。それより前の記録は、サブエージェントの分も main に入る。
--   2. 回との結び方は、ビュー run_costs の run_sessions と同じ。
--   3. main には、題を付けるなど、Claude Code が裏で使う小さいモデルの分も入る。
--   4. cost_usd は Claude Code が見積もった値で、請求の額とは違うことがある。
WITH linked AS (
  SELECT repository, issue, run, session_id FROM sessions WHERE issue IS NOT NULL AND run IS NOT NULL
  UNION
  SELECT c.repository, c.issue, c.run, c.session_id
  FROM routine_claims AS c
  JOIN sessions AS s ON s.session_id = c.session_id
  WHERE c.claimed = 1 AND (s.issue IS NULL OR s.run IS NULL)
)
SELECT
  r.repository,
  r.issue,
  r.run,
  r.job,
  COALESCE(json_extract(e.attributes, '$."agent.name"'), 'main') AS role,
  json_extract(e.attributes, '$.agent_id') AS agent,
  e.model,
  COUNT(*) AS api_requests,
  SUM(COALESCE(e.output_tokens, 0)) AS output_tokens,
  ROUND(SUM(COALESCE(e.cost_usd, 0)), 6) AS cost_usd
FROM runs AS r
JOIN linked AS l ON l.repository = r.repository AND l.issue = r.issue AND l.run = r.run
JOIN otel_events AS e ON e.session_id = l.session_id
WHERE e.name = 'claude_code.api_request'
GROUP BY r.repository, r.issue, r.run, r.job, role, agent, e.model
ORDER BY r.repository, r.issue DESC, r.run, SUM(COALESCE(e.cost_usd, 0)) DESC
