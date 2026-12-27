-- 繰り返された指摘（直近 30 日に 3 つ以上の PR で出た種類。ビュー repeated_findings。migrations/0054_findings.sql）
--
-- 何が分かるか:
--   どの種類の間違いが繰り返されているか。検査・手順書・設計のどれを直すかを選ぶ元にする。手を打った後は、減ったかも見る。
--
-- 読み方（1 行 = リポジトリ・検査・種類の組。リポジトリごとに prs の多い順）:
--   tool             検査・レビュー役の名前
--   kind             規則の名前か、レビュー役が書いた種類。failed は「検査が落ちた」だけ（規則の名前は別の行に出る）
--   prs              その種類が出た PR の数（直近 30 日）
--   prs_before       その前の 30 日の PR の数
--   findings         指摘の数（同じ PR で何度も出たものも数える）
--   stops            マージを止めた指摘の数
--   false_positives  誤検知と答えた指摘の数
--   example          いちばん新しい指摘の場所（中身はここから読む）
--
-- 前提:
--   1. 種類の読めない指摘（kind が NULL）と、PR の分からない指摘は数えない。
--   2. 記録は、0054 を当てた日の 30 日前から始まる。始めてから 30 日の間、prs_before は少なく出る。
--   3. PR の数で割っていない。マージの多い月は増える。
SELECT repository, tool, kind, prs, prs_before, findings, stops, false_positives, example
FROM repeated_findings
ORDER BY repository, prs DESC, findings DESC, tool, kind
