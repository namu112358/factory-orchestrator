-- 人と進めるセッションの、PR ごとの費用とトークン（ビュー session_pull_costs）
--
-- 何が分かるか:
--   どの作業（PR）に、いくらかかったか。自動の回の費用は run_costs と queries/cost-by-job.sql で出す。
--
-- 読み方（費用の多い順）:
--   pr       そのために費用を使った PR。NULL の行は、PR に結べなかった分（調べもの・相談・PR を作る前に終えたもの）の合計
--   title    PR を作ったときの題
--   sessions その PR のために動いたセッションの数
--   cost_usd Claude Code が見積もった費用（米ドル）。請求の額とは限らない
--   named_usd・same_work_usd・later_work_usd・time_only_usd
--            cost_usd の、結んだ根拠ごとの内訳（丸めの差を除き、足すと cost_usd）。当てはまる分が無ければ 0。
--            cost_usd か pr が NULL の行は NULL（pr が NULL の行は、全部が結べない分）
--              named: 作業を伝えたときに名指しした PR（申告そのもの）
--              same_work: 申告した作業の中で作った PR（作った後の直しも入る。作業の中では時刻で選ぶ）
--              later_work: 申告した作業では PR を作らず、後の作業で次に作った PR（推定）
--              time_only: 作業を 1 度も伝えていないセッションで、時刻の前後だけで選んだ PR（推定）
--   input_tokens・output_tokens・cache_read_tokens・cache_creation_tokens
--            4 つは重ならない（足すと、やりとりしたトークンの全部）。NULL は記録なし。大半は、単価の安い cache_read
--
-- 前提:
--   1. 1 つのセッションが PR をいくつも作ったら、時刻で分ける（決め方は migrations/20270101113730_otel_totals.sql の session_request_links）。
--      作業を伝えないまま前の PR を直した分は、次に作った PR に入る。
--      PR を名指しして作業を伝えた後、伝え直さずに新しい PR を作ると、その分も名指しした PR に入る。
--   2. /claim を呼んだセッション（回を取れなかったものも）は除く。
--   3. OTel の値を置いた環境のセッションだけ（docs/runbooks/setup.md の「人と進めるセッションを、自動の回とそろえる」）。
--      記録が届き始める前に作った PR は、行が無いか、少なく出る。
SELECT repository, pr, title, sessions, requests, cost_usd, named_usd, same_work_usd, later_work_usd,
  time_only_usd, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, first_at, last_at
FROM session_pull_costs
ORDER BY cost_usd DESC, repository, pr
