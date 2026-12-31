-- 毎時の突き合わせを待って始まった起動と、起動の前の待ち（この 14 日に起動を頼んだ回。3 文）
--
-- 何が分かるか:
--   1 文め: 仕事（job）ごとの、起動の全部の数（fires）と、そのうち毎時の突き合わせが起動した数（reconcile_fires）。
--   2 文め: 突き合わせが起動した回（1 行 = 1 回）。prev_* は、同じ Issue の直前の見直しのきっかけ・時刻・次に見直す予定。
--   3 文め: Issue ごとの、着手の待ち（refine-wait・implement-wait）に入ってから起動までの時間（整え・実装の起動だけ）。
--     started_by（reconcile: 突き合わせが起動・other: ほか）と reason で分ける。waits は時間の出せた回数、median_ms・total_ms は
--     その中央値と合計（ミリ秒）。no_wait は待ちの行が無いまま起動した回数（時間には混ぜない。この行は reason が NULL）。
--
-- reason（待ちの行すべてが同じときだけ名前を付け、混ざれば「分からない」）:
--   着手の止め: 起動する仕事が無い。前提・実装しない種類・人の PR のどれかは、記録からは分けられない。
--   起動の口の残り・1 日の上限: その見直しの次の見直しが、その理由の合図（fire-budget・auto-pick）で起きた。
--   分からない: ほか（枠・触るファイルの重なり・担当者などは、記録に残らない）。
--
-- 注意:
--   1. 突き合わせが起動した回を「Webhook だけでは始まらなかった」とは言い切れない。待っている期日やほかの合図は、突き合わせで
--      上書きされることがある（2 文めの prev_next_at_utc が起動の時刻より後なら、期日より早く突き合わせが起動している）。
--   2. 待ちの時間には、前提が開いていた間など、正しく待った時間も入る。
--   3. 数えるのは起動を頼んだ回（actions の fire）で、/fire が通った回ではない。
--   4. plan_shadow の engine = 'plan' かつ outcome = 'ok' の行だけを使う。直前の見直しと待ちの始まりは、期間より前の行も読む。
--   5. 期間とリポジトリは、3 文それぞれの since と scope を替える（'*' は全部、または 'owner/name'）。

-- 1 文め
WITH
since(days) AS (VALUES (14)),
scope(pattern) AS (VALUES ('*')),
fires AS (
  SELECT s.cause, json_extract(a.value, '$.job') AS job
  FROM plan_shadow AS s, json_each(s.actions) AS a
  WHERE s.engine = 'plan' AND s.outcome = 'ok' AND json_extract(a.value, '$.type') = 'fire'
    AND s.repository GLOB (SELECT pattern FROM scope)
    AND s.at >= (CAST(strftime('%s','now') AS INTEGER) - (SELECT days FROM since) * 86400) * 1000
)
SELECT job, COUNT(*) AS fires, SUM(cause = 'reconcile') AS reconcile_fires
FROM fires
GROUP BY job
ORDER BY job;

-- 2 文め
WITH
since(days) AS (VALUES (14)),
scope(pattern) AS (VALUES ('*')),
seq AS (
  SELECT repository, issue, at, cause,
    (SELECT json_extract(value, '$.job') FROM json_each(actions) WHERE json_extract(value, '$.type') = 'fire') AS fired_job,
    LAG(cause) OVER w AS prev_cause,
    LAG(at) OVER w AS prev_at,
    LAG(next_at) OVER w AS prev_next_at
  FROM plan_shadow
  WHERE engine = 'plan' AND outcome = 'ok' AND repository GLOB (SELECT pattern FROM scope)
  WINDOW w AS (PARTITION BY repository, issue ORDER BY at, rowid)
)
SELECT repository, issue, datetime(at / 1000, 'unixepoch') AS at_utc, fired_job AS job, prev_cause,
  datetime(prev_at / 1000, 'unixepoch') AS prev_at_utc,
  datetime(prev_next_at / 1000, 'unixepoch') AS prev_next_at_utc
FROM seq
WHERE cause = 'reconcile' AND fired_job IS NOT NULL
  AND at >= (CAST(strftime('%s','now') AS INTEGER) - (SELECT days FROM since) * 86400) * 1000
ORDER BY at, repository, issue;

-- 3 文め
WITH
since(days) AS (VALUES (14)),
scope(pattern) AS (VALUES ('*')),
seq AS (
  SELECT rowid AS rid, repository, issue, at, cause, phase, job,
    (SELECT json_extract(value, '$.job') FROM json_each(actions) WHERE json_extract(value, '$.type') = 'fire') AS fired_job,
    LEAD(cause) OVER w AS next_cause
  FROM plan_shadow
  WHERE engine = 'plan' AND outcome = 'ok' AND repository GLOB (SELECT pattern FROM scope)
  WINDOW w AS (PARTITION BY repository, issue ORDER BY at, rowid)
),
-- head: 状態が替わったか、前の行が起動した所で、区間を分ける（同じ Issue の 2 回の待ちを足さない）
marked AS (
  SELECT *,
    CASE WHEN phase IS LAG(phase) OVER w AND LAG(fired_job) OVER w IS NULL THEN 0 ELSE 1 END AS head,
    CASE
      WHEN job IS NULL THEN '着手の止め'
      WHEN next_cause = 'fire-budget' THEN '起動の口の残り'
      WHEN next_cause = 'auto-pick' THEN '1 日の上限'
      ELSE '分からない'
    END AS why
  FROM seq
  WINDOW w AS (PARTITION BY repository, issue ORDER BY at, rid)
),
grouped AS (
  SELECT *, SUM(head) OVER (PARTITION BY repository, issue ORDER BY at, rid) AS grp
  FROM marked
),
-- その行までの、区間の始まりと理由
running AS (
  SELECT *,
    MIN(at) OVER g AS started_at,
    MIN(why) OVER g AS why_min,
    MAX(why) OVER g AS why_max
  FROM grouped
  WINDOW g AS (PARTITION BY repository, issue, grp ORDER BY at, rid)
),
before AS (
  SELECT repository, issue, at, cause, fired_job,
    LAG(phase) OVER w AS prev_phase,
    LAG(fired_job) OVER w AS prev_fired,
    LAG(started_at) OVER w AS started_at,
    LAG(why_min) OVER w AS why_min,
    LAG(why_max) OVER w AS why_max
  FROM running
  WINDOW w AS (PARTITION BY repository, issue ORDER BY at, rid)
),
-- waited: 起動の直前の行が、その仕事の待ち
starts AS (
  SELECT repository, issue, at, started_at, why_min, why_max,
    CASE WHEN cause = 'reconcile' THEN 'reconcile' ELSE 'other' END AS started_by,
    prev_phase IS fired_job || '-wait' AND prev_fired IS NULL AS waited
  FROM before
  WHERE fired_job IN ('refine', 'implement')
    AND at >= (CAST(strftime('%s','now') AS INTEGER) - (SELECT days FROM since) * 86400) * 1000
),
items AS (
  SELECT repository, issue, started_by,
    CASE WHEN waited THEN CASE WHEN why_min = why_max THEN why_min ELSE '分からない' END END AS reason,
    CASE WHEN waited THEN at - started_at END AS ms
  FROM starts
),
ranked AS (
  SELECT *,
    ROW_NUMBER() OVER (PARTITION BY repository, issue, started_by, reason ORDER BY ms) AS rn,
    COUNT(*) OVER (PARTITION BY repository, issue, started_by, reason) AS n
  FROM items
)
SELECT repository, issue, started_by, reason,
  COUNT(ms) AS waits,
  AVG(CASE WHEN rn IN ((n + 1) / 2, (n + 2) / 2) THEN ms END) AS median_ms,
  SUM(ms) AS total_ms,
  SUM(ms IS NULL) AS no_wait
FROM ranked
GROUP BY repository, issue, started_by, reason
ORDER BY repository, issue, started_by, reason;
