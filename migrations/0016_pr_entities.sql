-- PR・PR の版・チェック・レビューを、実体と事実の表として持つ（Issue #79。データの設計の 1。設計は Issue #67 のコメント）。
--
-- 今ある表・行は消さない。足した列は、今ある行では NULL のまま（作り直しの問い合わせは、足した後の行だけを読む）。
-- 時刻はすべて UNIX 時刻のミリ秒。本文・コメントの文・タイトルは残さない。
--
-- 外部キーの制約は付けない。出来事は順が入れ替わって届く（チェックやレビューが PR の出来事より先に届く）ので、
-- 制約があると、親の行がまだ無い書き込みが落ちる（D1 は外部キーを確かめる。batch の中で 1 つ落ちると、指揮の記録の書き込みが
-- 丸ごと止まる）。表の間は、pr・(pr, sha) の列で結ぶ。

-- 1. GitHub の出来事に、commit と差分の大きさを足す。
--    sha: 出来事の commit（pull_request は PR の頭・check_run と check_suite は head_sha・pull_request_review は commit_id）。
--    additions・deletions・changed_files: pull_request の出来事の、その時の PR の差分の大きさ（ほかの出来事は NULL）。
--    fact: PR・チェック・レビューの事実（src/core/pulls.ts の PrFact の JSON。本文は入れない）。下の 4 つの表を
--    作り直す問い合わせ（queries/rebuild-*.sql）が読む。
ALTER TABLE github_events ADD COLUMN sha TEXT;
ALTER TABLE github_events ADD COLUMN additions INTEGER;
ALTER TABLE github_events ADD COLUMN deletions INTEGER;
ALTER TABLE github_events ADD COLUMN changed_files INTEGER;
ALTER TABLE github_events ADD COLUMN fact TEXT;

CREATE INDEX github_events_sha ON github_events (pr, sha) WHERE sha IS NOT NULL;

-- 2. 受け箱に、指揮へ渡す PR の事実（PrFact の JSON）を足す。番の出来事にならない出来事（PR に commit を積んだ・
--    数えないチェックなど）は、event を 'null' にし、Issue を引けなければ issue を 0 にして入れる（指揮は事実だけを書く）。
ALTER TABLE director_inbox ADD COLUMN pull TEXT;

-- 3. 実体の表（もの 1 つにつき 1 行。指揮が書き直す）

-- PR。updated_at（GitHub の本文の updated_at）が新しい出来事だけで書き直す。
CREATE TABLE pull_requests (
  pr INTEGER PRIMARY KEY,            -- PR の番号
  issue INTEGER,                     -- ブランチ（claude/issue-<番号>）から引いた Issue（引けなければ NULL）
  head_ref TEXT,                     -- PR のブランチの名前
  author TEXT,                       -- PR を作った人のログイン名
  opened_at INTEGER,                 -- 作った時刻（created_at）
  ready_at INTEGER,                  -- 最初に Ready になった時刻（draft でなく作った・Ready にした。まだなら NULL）
  merged_at INTEGER,                 -- マージした時刻
  closed_at INTEGER,                 -- 閉じた時刻（マージでも埋まる）
  merge_sha TEXT,                    -- マージの commit（マージしたときだけ）
  updated_at INTEGER                 -- 書き直しに使った出来事の updated_at
);

CREATE INDEX pull_requests_issue ON pull_requests (issue, pr);

-- PR の版（PR の頭の commit）。指揮が、その commit を最初に見たときに 1 行を作る。
CREATE TABLE pr_revisions (
  pr INTEGER NOT NULL,
  sha TEXT NOT NULL,
  seq INTEGER NOT NULL,              -- この PR の何番めの版か（1 から。指揮が見た順で、積んだ順ではない。
                                     -- 後の commit のチェックが、その commit の synchronize より先に届くと、順が入れ替わりうる）
  issue INTEGER,                     -- Issue（引けなければ NULL）
  run INTEGER,                       -- この版を積んだ回（最初に見たときに、Issue の今の回が AI の番で取られていれば、その回。
                                     -- その回が pr-created・fixed で終わった後 10 分の内も、その回。ほかは NULL。src/core/pulls.ts の revisionRun）
  additions INTEGER,                 -- この版での PR の差分の大きさ（pull_request の出来事で分かったときだけ）
  deletions INTEGER,
  changed_files INTEGER,
  first_seen_at INTEGER NOT NULL,    -- 最初に見た出来事を受けた時刻
  PRIMARY KEY (pr, sha)
);

CREATE INDEX pr_revisions_issue ON pr_revisions (issue, run);

-- 4. 事実の表（起きたこと 1 つにつき 1 行。足すだけ）

-- 終わったチェック（check_run の completed だけ）。
CREATE TABLE check_results (
  id INTEGER PRIMARY KEY,            -- GitHub のチェックの ID
  pr INTEGER,                        -- 付いた PR（最初の 1 つ。無ければ NULL）
  sha TEXT,                          -- チェックの commit（head_sha）
  name TEXT NOT NULL,                -- チェックの名前（check・pullfrog-approval など）
  app_slug TEXT,                     -- チェックを付けた App
  conclusion TEXT,                   -- 結論（success・failure など）
  started_at INTEGER,
  completed_at INTEGER
);

CREATE INDEX check_results_pr ON check_results (pr, sha, name);

-- 出したレビュー（pull_request_review の submitted だけ）。本文は残さない。
CREATE TABLE reviews (
  id INTEGER PRIMARY KEY,            -- GitHub のレビューの ID
  pr INTEGER NOT NULL,
  sha TEXT,                          -- レビューの対象の commit（commit_id）
  reviewer TEXT,                     -- 書き手のログイン名
  reviewer_kind TEXT NOT NULL CHECK (reviewer_kind IN ('pullfrog', 'human', 'other')),
  state TEXT,                        -- approved・changes_requested・commented（小文字）
  blocking_count INTEGER,            -- 止める指摘の数の近い値（Pullfrog だけ。本文の頭の要約の行の数で数える。行の指摘（P1 など）
                                     -- そのものは数えないので、要約 1 行に 2 つの指摘がまとまるとずれる。読めない書式・ほかの書き手は NULL）
  nonblocking_count INTEGER,         -- 止めない指摘の数（同じ）
  parsed INTEGER CHECK (parsed IN (0, 1)), -- 1: 本文の書式を読めた・0: 読めない（件数は NULL）・
                                     -- NULL: 数えない（ほかの書き手・本文の無い Pullfrog のレビュー（スレッドへの返事））
  submitted_at INTEGER
);

CREATE INDEX reviews_pr ON reviews (pr, sha);

-- 5. ビュー: 1 行 = PR の版。差分の大きさ・CI のチェック（check）の結論と時間・Pullfrog の合否と指摘の件数。
--    同じ版で同じチェックが何度か終わったとき（流し直し）・レビューが何度か出たときは、いちばん後のものを出す
--    （レビューは、数えたもの（parsed が NULL でない）だけ。本文の無い返事は飛ばす）。
--    チェックは名前と App で縛る（src/core/rules.ts の CI_CHECK_NAMES と github-actions・PULLFROG_CHECK_NAME と PULLFROG_APP_SLUG）。
CREATE VIEW review_rounds AS
WITH ci AS (
  SELECT pr, sha, conclusion, started_at, completed_at,
         ROW_NUMBER() OVER (PARTITION BY pr, sha ORDER BY completed_at DESC, id DESC) AS n
  FROM check_results
  WHERE name = 'check' AND app_slug = 'github-actions'
),
approval AS (
  SELECT pr, sha, conclusion,
         ROW_NUMBER() OVER (PARTITION BY pr, sha ORDER BY completed_at DESC, id DESC) AS n
  FROM check_results
  WHERE name = 'pullfrog-approval' AND app_slug = 'pullfrog'
),
review AS (
  SELECT pr, sha, state, blocking_count, nonblocking_count, parsed,
         ROW_NUMBER() OVER (PARTITION BY pr, sha ORDER BY submitted_at DESC, id DESC) AS n
  FROM reviews
  WHERE reviewer_kind = 'pullfrog' AND parsed IS NOT NULL
)
SELECT
  r.pr,
  r.seq,
  r.sha,
  r.issue,
  r.run,
  r.additions,
  r.deletions,
  r.changed_files,
  r.first_seen_at,
  ci.conclusion AS check_conclusion,
  ci.completed_at - ci.started_at AS check_ms,
  approval.conclusion AS pullfrog_conclusion,
  review.state AS pullfrog_review_state,
  review.blocking_count,
  review.nonblocking_count,
  review.parsed AS review_parsed
FROM pr_revisions AS r
LEFT JOIN ci ON ci.pr = r.pr AND ci.sha = r.sha AND ci.n = 1
LEFT JOIN approval ON approval.pr = r.pr AND approval.sha = r.sha AND approval.n = 1
LEFT JOIN review ON review.pr = r.pr AND review.sha = r.sha AND review.n = 1;
