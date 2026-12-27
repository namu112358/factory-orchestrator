-- push の前の検査に、手元で何分かかっているか（週と検査ごと。local_checks。migrations/0052_local_checks.sql）
--
-- 何が分かるか:
--   検査を毎回流す時間の合計と、そのうち何回が push を止めたか。検査を足す・外すときに、突き返しが減った分と比べる。
--
-- 読み方（1 行 = リポジトリ・週・検査。week の新しい順、同じ週は minutes の多い順）:
--   week         週の始まり（月曜。UTC。'YYYY-MM-DD'）
--   runs         流した回数
--   stops        落ちて push を止めた回数
--   avg_seconds  1 回の平均
--   max_seconds  いちばん長かった 1 回
--   minutes      合計
--
-- 前提:
--   1. 落ちたらそこで止めるので、後ろの検査ほど runs が少ない。
--   2. PR のコメントに載った記録だけ（queries/local-findings.sql の前提と同じ）。
SELECT
  repository,
  date(at / 1000, 'unixepoch', 'weekday 0', '-6 days') AS week,
  name,
  COUNT(*) AS runs,
  SUM(verdict = 'stop') AS stops,
  ROUND(AVG(duration_ms) / 1000, 1) AS avg_seconds,
  ROUND(MAX(duration_ms) / 1000.0, 1) AS max_seconds,
  ROUND(SUM(duration_ms) / 60000.0, 1) AS minutes
FROM local_checks
GROUP BY repository, week, name
ORDER BY week DESC, repository, minutes DESC, name
