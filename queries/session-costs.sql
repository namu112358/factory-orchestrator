-- 人と進めるセッションの、PR ごとの費用とトークン（ビュー session_pull_costs）
--
-- 何が分かるか:
--   どの作業（PR）に、いくらかかったか。自動の回の費用は run_costs と queries/cost-by-job.sql で出す。
--
-- 読み方（列は repository・pr・title・sessions・requests・cost_usd・input_tokens・output_tokens・first_at・last_at。費用の多い順）:
--   pr       POST /pull で結んだ PR。NULL の行は、PR に結べなかったセッション（調べもの・相談・PR を作る前に終えたもの）の合計
--   sessions その PR に結んだセッションの数
--   cost_usd Claude Code が見積もった費用（米ドル）。請求の額とは限らない
--
-- 前提:
--   1. 1 つのセッションが PR を n 個作ったら、費用もトークンも n 等分する（合計が元の記録とそろうように）。requests は等分しない。
--   2. /claim を呼んだセッション（回を取れなかったものも）は除く。
--   3. OTel の値を置いた環境のセッションだけ（docs/runbooks/setup.md の「人と進めるセッションを、自動の回とそろえる」）。
SELECT repository, pr, title, sessions, requests, cost_usd, input_tokens, output_tokens, first_at, last_at
FROM session_pull_costs
ORDER BY cost_usd DESC, repository, pr
