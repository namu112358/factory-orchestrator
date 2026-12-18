-- 止まった理由の内訳
--
-- 何が分かるか:
--   1. 人の番に移った理由ごとの件数（turn_transitions）。
--   2. セッションの知らせ（session_signals）の種類ごとの件数。
--
-- 読み方（列は source・reason・n・meaning）:
--   source = 'transition' の行: reason は番を動かした出来事の種類。人の番に移った件数（n）。
--     expire = 期限切れ・blocked = 確認事項（needs:answer）・review-changes = レビューの指摘
--     review-passed = 通ったが人が確かめる・unready = 着手の合図が崩れた（人が status:ready か implement:auto を外した・
--     implement:interactive を付けた）・hold = 人が needs:help を付けた（ラベルの組は src/flow/core/flow.json の labels）
--     ほかの reason が来たときは、meaning を '(そのほか)' にして、そのまま出す。件数があるものだけが行になる。
--   source = 'signal' の行: reason は知らせの種類（alive・waiting・denied・stop・end）。n は届いた件数。
--     件数が 0 の種類も行になる。waiting は許可待ち、denied は許可されなかった操作、stop は応答の終わり、end はセッションの終わり。
--   並びは、transition の行が先、件数の多い順。
--
-- 前提:
--   1. 人の番に移った回数を数える（番が人以外から人に変わった行）。同じ Issue が何度も止まれば、その回数だけ数える。
--   2. 「止まった回の 8 割で種類が記録に残る」の分母（止まった回の数）は、この問い合わせでは出せない。
--      turn_transitions の reason は必ず値があるので、ここに出るのは「記録に残った止まり」だけで、
--      記録に残らなかった止まり（知らせが届かなかったセッションなど）は数えられない。
--   3. session_signals は、届いたものをすべて残す表なので、alive が多くなる。止まった理由の分母にはしない。
WITH
-- 1 つのリポジトリだけを見るときは、scope の '*' を 'owner/name' に替える（'*' は全部。Issue #135。docs/design/repositories.md）
scope(pattern) AS (VALUES ('*'))
SELECT
  'transition' AS source,
  reason,
  COUNT(*) AS n,
  CASE reason
    WHEN 'expire' THEN '期限切れ'
    WHEN 'blocked' THEN '確認事項'
    WHEN 'review-changes' THEN 'レビューの指摘'
    WHEN 'review-passed' THEN '通ったが人が確かめる'
    WHEN 'unready' THEN '着手の合図が崩れた'
    WHEN 'hold' THEN '人が needs:help を付けた'
    ELSE '(そのほか)'
  END AS meaning
FROM turn_transitions
WHERE to_turn = 'human' AND from_turn <> 'human' AND repository GLOB (SELECT pattern FROM scope)
GROUP BY reason
UNION ALL
SELECT
  'signal' AS source,
  k.kind AS reason,
  COUNT(s.id) AS n,
  CASE k.kind
    WHEN 'alive' THEN '生きている（道具を使った）'
    WHEN 'waiting' THEN '許可などの待ち'
    WHEN 'denied' THEN '操作が許可されなかった'
    WHEN 'stop' THEN '応答の終わり'
    WHEN 'end' THEN 'セッションの終わり'
  END AS meaning
FROM (
  SELECT 'alive' AS kind
  UNION ALL SELECT 'waiting'
  UNION ALL SELECT 'denied'
  UNION ALL SELECT 'stop'
  UNION ALL SELECT 'end'
) k
LEFT JOIN session_signals s ON s.kind = k.kind AND s.repository GLOB (SELECT pattern FROM scope)
GROUP BY k.kind
ORDER BY 1 DESC, 3 DESC, 2
