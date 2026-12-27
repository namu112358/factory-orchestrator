-- 影のときに、オーケストレーターがしようとした書き込み（起動・ラベル・Ready）を、Issue・時刻・種類・中身で引く（Issue #286）
--
-- 何が分かるか:
--   DIRECTOR_MODE が live でない（影の）間に、オーケストレーターが GitHub と Routine に送るはずだったこと。人が、GitHub に残る今の仕組みの結果
--   （ラベルの変化）と、この結果を突き合わせる（docs/runbooks/shadow.md）。
--   引くのは、D1 の director_actions の shadow = 1 の行。
--
-- 読み方（1 行が 1 つのしようとした書き込み）:
--   repository    リポジトリ（owner/name）
--   issue         Issue の番号
--   at            決めた時刻（UNIX 時刻のミリ秒）
--   kind          種類。fire（Routine の起動）・label（ラベルを写す）・ready（PR を Ready にする）
--   job           fire のときの仕事（implement・fix・refine など）。ほかは NULL
--   run           fire のときの回の番号。ほかは NULL
--   label_add     label のときに足すラベル（JSON の配列）。ほかは NULL
--   label_remove  label のときに外すラベル（JSON の配列）。ほかは NULL
--   pr            ready のときの PR の番号。ほかは NULL
--   sha           ready のときの頭の commit。ほかは NULL
--   reason        決めた理由（plan:<状態> など）
--   並びは at、同じ時刻なら repository・issue・種類・元の行の順。
--
-- 前提:
--   1. director_actions は shadow = 1 の行だけを使う（live で送った行は使わない）。
--   2. ラベルの写しは、同じ見直しの中の足す・外すをまとめた 1 行。
WITH
-- 1 つのリポジトリだけを見るときは、scope の '*' を 'owner/name' に替える（'*' は全部。Issue #135。docs/design/repositories.md）
scope(pattern) AS (VALUES ('*')),
-- 時間帯で絞るときは、since・until を UNIX 時刻のミリ秒に替える（既定は全部）
span(since, until) AS (VALUES (0, 9223372036854775807)),
actions AS (
  SELECT
    a.repository,
    a.issue,
    a.at,
    a.type AS kind,
    a.job,
    a.run,
    a.label_add,
    a.label_remove,
    a.pr,
    a.sha,
    a.reason,
    a.rowid AS rid
  FROM director_actions a
  WHERE a.shadow = 1
    AND a.repository GLOB (SELECT pattern FROM scope)
    AND a.at >= (SELECT since FROM span)
    AND a.at < (SELECT until FROM span)
)
SELECT
  repository,
  issue,
  at,
  kind,
  job,
  run,
  label_add,
  label_remove,
  pr,
  sha,
  reason
FROM actions
ORDER BY at, repository, issue, kind, rid;
