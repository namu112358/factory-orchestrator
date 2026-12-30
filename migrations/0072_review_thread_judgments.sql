-- レビューのスレッドの判定の結果と、後から判定し直すための控え（docs/design/worker.md の「レビューのスレッドの判定」）。
-- 配る順: 先にこのマイグレーションを当て、その後で本体の Worker を配る。

-- state には、found のほかに asked（判定を頼んだ）・judged（判定した）・undecided（どちらでも判定できなかった）・
-- moved（判定の前に、頭の commit か返信が替わったか、スレッドが閉じた）が入る
ALTER TABLE review_thread_targets ADD COLUMN batch TEXT;    -- まとめて判定するスレッドの印
ALTER TABLE review_thread_targets ADD COLUMN verdict TEXT;  -- close・instruct・human。判定していなければ NULL
ALTER TABLE review_thread_targets ADD COLUMN failure TEXT;  -- 判定できなかった理由
CREATE INDEX IF NOT EXISTS review_thread_targets_batch ON review_thread_targets (batch);

-- 文を残す、例外の表。90 日で消す（src/reconcile/judgments.ts）。秘密らしい名前のある文は残さない（src/dispatch/core/kept-text.ts）
CREATE TABLE IF NOT EXISTS review_thread_judgments (
  repository TEXT NOT NULL,
  thread TEXT NOT NULL,
  sha TEXT NOT NULL,                  -- 判定した頭の commit
  last_reply INTEGER NOT NULL,        -- review_thread_targets の last_reply
  pr INTEGER NOT NULL,
  base_sha TEXT NOT NULL,             -- 土台の commit
  url TEXT NOT NULL,                  -- スレッドの URL
  path TEXT NOT NULL,
  line INTEGER,                       -- 頭の commit の行。古くなったスレッドと、消した行への指摘では NULL
  finding_by TEXT NOT NULL,           -- bot・person・gone（消えたアカウント）
  finding TEXT,                       -- 残さなかった文は NULL（ほかの文の列も同じ）
  replies TEXT NOT NULL CHECK (json_valid(replies)),  -- [{by, text}]
  code TEXT,                          -- 指摘の場所の前後の行
  answered TEXT NOT NULL,             -- AI の答えのまま。材料に欠けのある close は、verdict を human にする
  verdict TEXT NOT NULL,              -- close・instruct・human
  reason TEXT,
  instruction TEXT,                   -- 指示か、人へのおすすめ。close なら NULL
  dropped TEXT NOT NULL CHECK (json_valid(dropped)),  -- [{text, why}]。残さなかった文と、その理由
  guide TEXT NOT NULL,                -- 判定の手順の版（渡した文の SHA-256 の頭）
  model TEXT,                         -- Routine の判定では分からないので NULL
  judged_by TEXT NOT NULL,            -- routine・claude
  judged_at INTEGER NOT NULL,
  PRIMARY KEY (repository, thread, sha, last_reply)
);
CREATE INDEX IF NOT EXISTS review_thread_judgments_at ON review_thread_judgments (judged_at);

-- 台帳から外したリポジトリの控えを、行と一緒に消す。毎時に「台帳に無いリポジトリ」を探して消すと、同じ D1 を使う別の Worker が
-- 環境変数で受け持つリポジトリの分まで消える
CREATE TRIGGER IF NOT EXISTS review_thread_judgments_removed AFTER DELETE ON repositories
BEGIN
  DELETE FROM review_thread_judgments WHERE lower(repository) = lower(OLD.repository);
END;
