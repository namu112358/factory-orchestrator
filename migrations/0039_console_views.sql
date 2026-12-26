-- 管理画面にログインした人が、GitHub で見られるリポジトリ（Issue #896。docs/design/console.md の「見られるリポジトリ」）。
-- 配る順: 先にこのマイグレーションを当て、その後で管理画面の Worker を配る。表が無い間、管理画面はログインを断る。

-- 1 回のログイン（id）とアカウントに 1 行。リポジトリの数だけ行を書かないよう、名前は JSON の並びで持つ。
-- 期限の切れた行は、次にだれかがログインしたときに消す
CREATE TABLE IF NOT EXISTS console_views (
  id TEXT NOT NULL,
  account TEXT NOT NULL CHECK (account = lower(trim(account)) AND account <> ''),
  repositories TEXT NOT NULL CHECK (json_valid(repositories)),   -- 小文字の `持ち主/名前` の並び
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (id, account)
);

CREATE INDEX IF NOT EXISTS console_views_expires ON console_views (expires_at);
