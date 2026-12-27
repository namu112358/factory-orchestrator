-- 影のときに、オーケストレーターがしようとした書き込み（起動・ラベル・Ready・ステータス）を、Issue・時刻・種類・中身で引く（Issue #286）
--
-- 何が分かるか:
--   DIRECTOR_MODE が live でない（影の）間に、オーケストレーターが GitHub と Routine に送るはずだったこと。人が、GitHub に残る今の仕組みの結果
--   （ラベル・ステータスの変化）と、この結果を突き合わせる（docs/runbooks/shadow.md）。記録は、今の 2 か所を合わせて引く。
--   - 起動・ラベル・Ready: D1 の director_actions の shadow = 1 の行
--   - ステータス: D1 の plan_shadow（engine = 'plan' の見直しの記録）の actions（JSON の配列）の type = 'status' の要素
--     （ステータスは director_actions に入れない。src/director/statements.ts の statement の注記）
--
-- 読み方（1 行が 1 つのしようとした書き込み）:
--   repository    リポジトリ（owner/name）
--   issue         Issue の番号
--   at            決めた時刻（UNIX 時刻のミリ秒）
--   kind          種類。fire（Routine の起動）・label（ラベルを写す）・ready（PR を Ready にする）・status（Issue のステータスを書く）
--   job           fire のときの仕事（implement・fix・refine など）。ほかは NULL
--   run           fire のときの回の番号。ほかは NULL
--   label_add     label のときに足すラベル（JSON の配列）。ほかは NULL
--   label_remove  label のときに外すラベル（JSON の配列）。ほかは NULL
--   pr            ready のときの PR の番号。ほかは NULL
--   sha           ready のときの頭の commit。ほかは NULL
--   status_name   status のときに書くステータスの名前。ほかは NULL
--   reason        決めた理由（plan:<状態> など）。status は、見直しのきっかけ（plan_shadow.cause）
--   source        引いた表（director_actions・plan_shadow）
--   並びは at、同じ時刻なら repository・issue・種類・元の行の順。
--
-- 前提:
--   1. director_actions は shadow = 1 の行だけを使う（live で送った行は使わない）。
--   2. plan_shadow には影かどうかの列が無い（live でも見直しごとに 1 行残る）。ステータスの行は、影で動かしている
--      リポジトリ・時間帯に絞って読む（scope と、下の since・until）。live の間のステータスの書き込みの結果は status_writes にある。
--   3. ステータスは、見直しで GitHub の今のステータスと違うと決めたときだけ actions に入る（同じなら入らない）。
--      PLAN_WRITE_STATUS が無いと live でも書かないが、しようとしたこととして actions には入る。
--   4. ラベルの写しは、同じ見直しの中の足す・外すをまとめた 1 行。見直しの記録の actions の labels は、ここでは引かない
--      （director_actions の label の行と同じ中身のため）。
--   5. 読めなかった見直し（outcome が ok でない）は actions が NULL なので、行が出ない。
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
    NULL AS status_name,
    a.reason,
    'director_actions' AS source,
    a.rowid AS rid
  FROM director_actions a
  WHERE a.shadow = 1
    AND a.repository GLOB (SELECT pattern FROM scope)
    AND a.at >= (SELECT since FROM span)
    AND a.at < (SELECT until FROM span)
),
statuses AS (
  SELECT
    p.repository,
    p.issue,
    p.at,
    'status' AS kind,
    NULL AS job,
    NULL AS run,
    NULL AS label_add,
    NULL AS label_remove,
    NULL AS pr,
    NULL AS sha,
    json_extract(j.value, '$.name') AS status_name,
    p.cause AS reason,
    'plan_shadow' AS source,
    p.rowid AS rid
  FROM plan_shadow p, json_each(p.actions) j
  WHERE p.engine = 'plan'
    AND p.actions IS NOT NULL
    AND json_valid(p.actions)
    AND json_extract(j.value, '$.type') = 'status'
    AND p.repository GLOB (SELECT pattern FROM scope)
    AND p.at >= (SELECT since FROM span)
    AND p.at < (SELECT until FROM span)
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
  status_name,
  reason,
  source
FROM (SELECT * FROM actions UNION ALL SELECT * FROM statuses)
ORDER BY at, repository, issue, kind, rid;
