-- 手元の検査（Local CI）と CI の答えの食い違いを、検査ごとに数える（この 14 日に手元で流した commit。1 行 = リポジトリと検査）
--
-- 何が分かるか:
--   手元の合格を CI の代わりにしてよいか。手元が見逃した commit と、その手元の土台。
--
-- 読み方（手元の見逃しが多い順。数は、compared_prs のほかは commit の数）:
--   compared・compared_prs   突き合わせた commit と PR の数。次の 4 つを足すと compared になる
--   both_pass・both_fail     答えが同じ
--   local_pass_ci_fail       手元は合格、CI は不合格（手元の見逃し）
--   local_fail_ci_pass       手元は不合格、CI は合格
--   void                     手元で、どちらとも数えなかった（道具の版の違い・汚い作業ツリーなど）。CI の答えは見ない
--   not_compared             CI の答えが決まらず、比べなかった（前提の 1）
--   mismatches               食い違った commit（JSON の配列。新しい順）。kind は上の列の名前、base は手元の土台の SHA
--
-- 前提:
--   1. CI の答えは、手元の記録の jobs（その検査をする CI のジョブ）から読む。比べられるジョブは、success か、注釈を読み終わり、
--      落ちた検査の名前が分かり、用意（checkout・install）では落ちていない failure だけ。比べられるジョブのどれかでその検査が
--      落ちていれば不合格、全部のジョブが比べられて、どれでも落ちていなければ合格、ほかは not_compared。
--      途中・取り消し・飛ばした（skipped）・注釈をまだ読んでいない失敗は、not_compared に入る。
--   2. 同じ commit に結果がいくつもあれば、CI はジョブごとに最初に終わった success か failure（後のものを採ると、不安定な失敗が
--      消える）、手元は void を除いて最後の回を採る。void しか無ければ void。
--   3. 手元は head、PR の CI は main との merge commit を見る。土台が進んだだけでも答えが割れるので、base を見て分ける。
--   4. 手元が全部流したか、変更に関わるテストだけを流したかは、記録に無いので分けられない。
--   5. 失敗の注釈を読むのは 30 日前まで（src/reconcile/findings.ts）。since をそれより長くすると、読まれない失敗が外れて、
--      合格の側に偏る。
--   6. PR は、手元の記録が最初に届いたもの。積んだ PR では、別の PR のことがある。
WITH
since(days) AS (VALUES (14)),
from_(t) AS (SELECT CAST(strftime('%s', 'now') AS INTEGER) * 1000 - days * 86400000 FROM since),
local_ AS MATERIALIZED (
  SELECT repository, head, check_id, at, pr, base, verdict, jobs
  FROM (
    SELECT l.*, ROW_NUMBER() OVER (
      PARTITION BY l.repository, l.head, l.check_id ORDER BY l.verdict = 'void', l.at DESC, l.clone
    ) AS n
    FROM local_ci_checks AS l, from_ WHERE l.at > from_.t
  )
  WHERE n = 1
),
-- 手元の記録より先に終わった CI も拾うため、1 日だけ前から読む（check_results に commit だけの索引は無いので、期間で絞る）
job AS MATERIALIZED (
  SELECT repository, sha, name, id, conclusion
  FROM (
    SELECT c.*, ROW_NUMBER() OVER (
      PARTITION BY c.repository, c.sha, c.name ORDER BY c.completed_at, c.id
    ) AS n
    FROM check_results AS c, from_
    WHERE c.app_slug = 'github-actions' AND c.conclusion IN ('success', 'failure')
      AND c.completed_at > from_.t - 86400000
  )
  WHERE n = 1
),
-- findings.id は「チェックの ID:何番め」。CAST は数字でない所で止まるので、チェックの ID になる
failed AS MATERIALIZED (
  SELECT DISTINCT f.repository, CAST(f.id AS INTEGER) AS job_id, f.tool
  FROM findings AS f, from_
  WHERE f.source = 'ci' AND f.kind = 'failed' AND f.at > from_.t - 86400000
),
usable AS MATERIALIZED (
  SELECT j.repository, j.sha, j.name, j.id FROM job AS j
  WHERE j.conclusion = 'success' OR (
    EXISTS (SELECT 1 FROM finding_reads AS r WHERE r.repository = j.repository AND r.source = 'ci' AND r.subject = j.id)
    AND EXISTS (SELECT 1 FROM failed AS f WHERE f.repository = j.repository AND f.job_id = j.id)
    AND NOT EXISTS (
      SELECT 1 FROM failed AS f
      WHERE f.repository = j.repository AND f.job_id = j.id AND f.tool IN ('checkout', 'install')
    )
  )
),
-- 手元の 1 つの答えに、CI のジョブの数・比べられる数・その検査が落ちた数を並べる
paired AS (
  SELECT l.repository, l.head, l.check_id, l.at, l.pr, l.base, l.verdict,
    COUNT(DISTINCT want.value) AS jobs, COUNT(DISTINCT u.name) AS usable, COUNT(f.tool) AS failures
  FROM local_ AS l
  LEFT JOIN json_each(l.jobs) AS want
  LEFT JOIN usable AS u ON u.repository = l.repository AND u.sha = l.head AND u.name = want.value
  LEFT JOIN failed AS f ON f.repository = u.repository AND f.job_id = u.id AND f.tool = l.check_id
  GROUP BY l.repository, l.head, l.check_id
),
judged AS (
  SELECT *, CASE
      WHEN verdict = 'void' THEN 'void'
      WHEN failures > 0 THEN CASE verdict WHEN 'pass' THEN 'local_pass_ci_fail' ELSE 'both_fail' END
      WHEN jobs > 0 AND usable = jobs THEN CASE verdict WHEN 'pass' THEN 'both_pass' ELSE 'local_fail_ci_pass' END
      ELSE 'not_compared'
    END AS kind
  FROM paired
)
SELECT repository, check_id,
  COUNT(*) FILTER (WHERE kind NOT IN ('void', 'not_compared')) AS compared,
  COUNT(DISTINCT pr) FILTER (WHERE kind NOT IN ('void', 'not_compared')) AS compared_prs,
  COUNT(*) FILTER (WHERE kind = 'both_pass') AS both_pass,
  COUNT(*) FILTER (WHERE kind = 'both_fail') AS both_fail,
  COUNT(*) FILTER (WHERE kind = 'local_pass_ci_fail') AS local_pass_ci_fail,
  COUNT(*) FILTER (WHERE kind = 'local_fail_ci_pass') AS local_fail_ci_pass,
  COUNT(*) FILTER (WHERE kind = 'void') AS void,
  COUNT(*) FILTER (WHERE kind = 'not_compared') AS not_compared,
  json_group_array(json_object('kind', kind, 'commit', head, 'pr', pr, 'base', base) ORDER BY at DESC, head)
    FILTER (WHERE kind IN ('local_pass_ci_fail', 'local_fail_ci_pass')) AS mismatches
FROM judged
GROUP BY repository, check_id
ORDER BY local_pass_ci_fail DESC, local_fail_ci_pass DESC, repository, check_id
