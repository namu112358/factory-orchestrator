-- 第三者役の判定の対象にしたレビューのスレッド（docs/design/worker.md の「判定の要るレビューのスレッド」）。指摘と返信の文は残さない。
-- 配る順: 先にこのマイグレーションを当て、その後で本体の Worker を配る。
CREATE TABLE IF NOT EXISTS review_thread_targets (
  repository TEXT NOT NULL,
  thread TEXT NOT NULL,               -- GitHub の GraphQL のスレッドの ID
  sha TEXT NOT NULL,                  -- 対象にしたときの頭の commit
  last_reply INTEGER NOT NULL,        -- 数える返信のうち最後のものの ID。無ければ 0（NULL だと、一意の列で同じ対象が 2 度入る）
  pr INTEGER NOT NULL,
  round INTEGER NOT NULL,             -- このスレッドを対象にした何回めか（指示を返した回数ではない）
  state TEXT NOT NULL,                -- found（対象にした。まだ判定していない）
  judged_by TEXT,                     -- 判定した側。判定していなければ NULL
  found_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (repository, thread, sha, last_reply)
);
