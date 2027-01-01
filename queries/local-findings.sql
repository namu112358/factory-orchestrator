-- push の前に手元で突き返された回数（週と段ごと。local_findings。migrations/0038_local_findings.sql）
--
-- 何が分かるか:
--   どの検査・レビュー役が、週に何回 push を止めたか。CI に出る前に手元で直した分なので、CI の失敗（check_results）には出ない。
--
-- 読み方（1 行 = リポジトリ・週・段。week の新しい順、同じ週はリポジトリごとに stops の多い順）:
--   week     週の始まり（月曜。UTC。'YYYY-MM-DD'）
--   kind     check: 検査・review: サブエージェントのレビュー
--   name     検査・レビュー役の名前
--   stops    突き返した回数
--   passes   合格の回数（レビューだけ。検査は突き返しだけを記録する）
--   prs      突き返しのあった PR の数
--
-- 前提:
--   1. 中身を読むときは、次の文を流す:
--      SELECT pr, name, head, output FROM local_findings WHERE verdict = 'stop' AND name <> 'self-review' ORDER BY at DESC LIMIT 20
--   2. PR のコメントに載った記録だけ。フックの動かないセッション・PR にならなかったブランチの分・コメントが長くて一度も
--      載らなかった古い分は入らない。
--   3. 書いた本人の自己レビュー（name が self-review）は除く。止めた段ではなく、レビュー役と比べるための記録のため。
SELECT
  repository,
  date(at / 1000, 'unixepoch', 'weekday 0', '-6 days') AS week,
  kind,
  name,
  SUM(verdict = 'stop') AS stops,
  SUM(verdict = 'pass') AS passes,
  COUNT(DISTINCT CASE WHEN verdict = 'stop' THEN pr END) AS prs
FROM local_findings
WHERE name <> 'self-review'
GROUP BY repository, week, kind, name
ORDER BY week DESC, repository, stops DESC, kind, name
