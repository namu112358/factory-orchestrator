-- 人待ちの理由ごとの回数と時間（plan の見直しの記録から、人待ちに入った区間を作り、理由ごとに回数・中央値・最大を出す）
--
-- 何が分かるか:
--   決め方を plan に替えた後（DIRECTOR_ENGINE が plan）、どの理由（src/director/core/plan.ts の WaitReason）の人待ちに
--   何回入り、解けるまでに何ミリ秒かかったか。日ごとの推移は queries/human-waits-by-day.sql にある。
--
-- 読み方:
--   reason     人待ちの理由（WaitReason の 11 種類）
--   entries    人待ちに入った回数（まだ終わっていない区間も含む）
--   issues     その理由の人待ちに入った Issue の数
--   median_ms  終わった区間の時間の中央値（ミリ秒）。件数が偶数のときは、真ん中の 2 つの平均
--   max_ms     いちばん長かった区間の時間（ミリ秒）。max_repository・max_issue がその Issue のリポジトリと番号
--   open_count まだ終わっていない区間の数（下の「前提」の 4）
--   行は、記録が 0 件でも 11 の理由の分が出る（entries が 0 で、中央値などは NULL）。並びは reason の昇順。
--
-- 前提:
--   1. plan_shadow の engine = 'plan' かつ outcome = 'ok' の行だけを使う（影の行・読めなかった行は使わない）。
--   2. 同じ Issue の行を at（同じなら rowid）で並べ、wait が前の行と違う行（前の行が無い・NULL・別の理由）を変わり目とする。
--      wait が NULL でない変わり目を、人待ちに入った点とする。行の数では数えない（見直しは合図のたびに 1 行出るため）。
--   3. 区間は、入った行の時刻から、同じ Issue の次の変わり目（NULL に戻った、または別の理由に変わった行）の時刻まで。
--      別の理由に変わったときは、前の理由の区間はそこで終わり、新しい理由の区間が始まる。
--   4. 次の変わり目が無い区間は、終わっていないと見なし、時間（中央値・最大）に数えずに open_count で出す。
--      今の時刻までとして数えると、測るたびに値が変わるため（queries/phase-durations.sql の前提 3 と同じ）。
--   5. 解けた時刻は、変わり目を見た見直しの時刻なので、見直しの間隔のぶん遅めに出る
--      （毎時の突き合わせが、粗さの上限の目安）。
--   6. 記録は DIRECTOR_ENGINE を plan にした後からしか無い。切り替えの前から人待ちだった Issue は、
--      最初の行の時刻を入った時刻として数える。
--   7. queries/plan-durations-by-phase.sql（#173）の理由ごとの行は Issue ごとに区間を足した時間で数えるが、
--      ここは入りごとの区間 1 つを 1 件として数える。時刻は UNIX 時刻のミリ秒。
WITH
-- 1 つのリポジトリだけを見るときは、scope の '*' を 'owner/name' に替える（'*' は全部。Issue #135。docs/design/repositories.md）
scope(pattern) AS (VALUES ('*')),
plan_rows AS (
  SELECT rowid AS rid, repository, issue, at, wait
  FROM plan_shadow
  WHERE engine = 'plan' AND outcome = 'ok' AND repository GLOB (SELECT pattern FROM scope)
),
marked AS (
  SELECT
    rid,
    repository,
    issue,
    at,
    wait,
    LAG(wait) OVER (PARTITION BY repository, issue ORDER BY at, rid) AS prev_wait
  FROM plan_rows
),
changes AS (
  SELECT
    repository,
    issue,
    at,
    wait,
    LEAD(at) OVER (PARTITION BY repository, issue ORDER BY at, rid) AS ended_at
  FROM marked
  WHERE wait IS NOT prev_wait
),
spans AS (
  SELECT repository, issue, wait AS reason, at, ended_at
  FROM changes
  WHERE wait IS NOT NULL
),
ranked AS (
  SELECT
    reason,
    repository,
    issue,
    ended_at - at AS ms,
    ROW_NUMBER() OVER (PARTITION BY reason ORDER BY ended_at - at, repository, issue, at) AS rn,
    COUNT(*) OVER (PARTITION BY reason) AS n
  FROM spans
  WHERE ended_at IS NOT NULL
),
stats AS (
  SELECT
    reason,
    AVG(CASE WHEN rn IN ((n + 1) / 2, (n + 2) / 2) THEN ms END) AS median_ms,
    MAX(ms) AS max_ms,
    MAX(CASE WHEN rn = n THEN repository END) AS max_repository,
    MAX(CASE WHEN rn = n THEN issue END) AS max_issue
  FROM ranked
  GROUP BY reason
),
counts AS (
  SELECT
    reason,
    COUNT(*) AS entries,
    COUNT(DISTINCT repository || '#' || issue) AS issues,
    SUM(CASE WHEN ended_at IS NULL THEN 1 ELSE 0 END) AS open_count
  FROM spans
  GROUP BY reason
),
reasons(reason) AS (
  VALUES
    ('answer'),
    ('routine-failed'),
    ('expired'),
    ('fire-failed'),
    ('fire-mismatch'),
    ('check-halted'),
    ('fix-limit'),
    ('ready-failed'),
    ('pr-closed'),
    ('human'),
    ('missing'),
    ('pr-missing')
)
SELECT
  r.reason AS reason,
  COALESCE(c.entries, 0) AS entries,
  COALESCE(c.issues, 0) AS issues,
  s.median_ms AS median_ms,
  s.max_ms AS max_ms,
  s.max_repository AS max_repository,
  s.max_issue AS max_issue,
  COALESCE(c.open_count, 0) AS open_count
FROM reasons r
LEFT JOIN counts c ON c.reason = r.reason
LEFT JOIN stats s ON s.reason = r.reason
ORDER BY r.reason
