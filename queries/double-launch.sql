-- 二重の着手の数（同じ Issue の同じ回を、2 つ以上のセッションが取ったもの）
--
-- 何が分かるか:
--   routine_claims（/claim を受けるたびに 1 行）で、同じ Issue・同じ回（run）を取れた（claimed = 1）セッションが
--   2 つ以上あった組の数（取ったセッションが呼び直して取れたものは、同じ 1 つに数える）。合格の線は 0 件。あわせて、重なりが起きかけた跡（取れずに帰したセッション・
--   同じ依頼での 2 回めの起動・同じ回の起動の依頼の重なり）を数える。
--
-- 読み方（1 行だけ返る。記録が 0 件でも 1 行で、どれも 0）:
--   double_runs      2 つ以上が取れた（Issue, 回）の組の数（合格の線は 0）
--   extra_claims     余分に取れた数（各組の取れた数 − 1 の合計）
--   issues           その組がある Issue の数
--   turned_away      取れた回に、後から /claim して取れずに帰した呼び出しの数（2 つめのセッションが起動していた跡）
--                    止めている間（DIRECTOR_MODE=paused）に帰した /claim も、外した後に同じ回を取れれば入る
--   double_fired     同じ依頼（Issue・回・仕事）で、/fire が 2 回以上セッションを起動したかもしれない数
--                    （routine_fire_attempts の fired と、結果の分からない NULL を起動に数える）
--   double_requests  同じ Issue・同じ回で、オーケストレーターが起動を 2 回以上頼んだ組の数（director_actions の fire。影の間も数えられる）
--   どの Issue・どの回かを見るときは、下の最後の SELECT を `SELECT issue, run, won, lost FROM claims` に替えて流す。
--
-- 前提:
--   1. 取れるのは回ごとに 1 つ（オーケストレーターが回ごとに 1 行だけ持つ）なので、double_runs は 0 のはず。0 でなければオーケストレーターの誤り。
--   2. /fire の後、結果をオーケストレーターに渡す前に受け手が落ちた起動は、結果の分からない行（result が NULL）として残る。
--      double_fired はそれも起動に数える（落ちる前に起動していたかは分からないので、多めに出る）。
--      実際に 2 つめのセッションが /claim した跡は turned_away で見る。
--   3. 仕事（job）は分けない。出し直し（implement）も起こし直し（rereview）も同じ数え方。
--   4. オーケストレーターは id で重複を捨てて書くので、D1 に書き直しただけでは増えない。
--   5. 取ったのと同じ session_id の呼び直しは、オーケストレーターが取れたものとして答える（src/dispatch/claim-store.ts の reclaim）。
--      session_id の無い呼び出しは、1 つずつ別のセッションに数える。
WITH
-- 1 つのリポジトリだけを見るときは、scope の '*' を 'owner/name' に替える（'*' は全部。Issue #135。docs/design/repositories.md）
scope(pattern) AS (VALUES ('*')),
claims AS (
  SELECT repository, issue, run,
         COUNT(DISTINCT CASE WHEN claimed = 1 THEN COALESCE(session_id, id) END) AS won,
         SUM(1 - claimed) AS lost
  FROM routine_claims
  WHERE repository GLOB (SELECT pattern FROM scope)
  GROUP BY repository, issue, run
),
dup AS (
  SELECT repository, issue, run, won FROM claims WHERE won >= 2
),
fired AS (
  SELECT repository, issue, run, job
  FROM routine_fire_attempts
  WHERE (result = 'fired' OR result IS NULL) AND repository GLOB (SELECT pattern FROM scope)
  GROUP BY repository, issue, run, job
  HAVING COUNT(*) >= 2
),
requested AS (
  SELECT repository, issue, run
  FROM director_actions
  WHERE type = 'fire' AND repository GLOB (SELECT pattern FROM scope)
  GROUP BY repository, issue, run
  HAVING COUNT(*) >= 2
)
SELECT
  (SELECT COUNT(*) FROM dup) AS double_runs,
  (SELECT COALESCE(SUM(won - 1), 0) FROM dup) AS extra_claims,
  (SELECT COUNT(*) FROM (SELECT DISTINCT repository, issue FROM dup)) AS issues,
  (SELECT COALESCE(SUM(lost), 0) FROM claims WHERE won >= 1) AS turned_away,
  (SELECT COUNT(*) FROM fired) AS double_fired,
  (SELECT COUNT(*) FROM requested) AS double_requests
