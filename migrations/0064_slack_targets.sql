-- 管理画面で登録する Slack の利用者の対応と、テスト送信の頼み（docs/design/console.md の「連携」）。
-- 配る順: 先にこのマイグレーションを当て、その後で本体の Worker、管理画面の Worker の順に配る。
CREATE TABLE IF NOT EXISTS slack_users (
  account TEXT NOT NULL,              -- 小文字
  login TEXT NOT NULL,                -- GitHub のログイン名（小文字）
  slack_id TEXT NOT NULL,             -- Slack のメンバー ID
  updated_by TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (account, login)
);

CREATE TABLE IF NOT EXISTS slack_tests (
  id TEXT PRIMARY KEY NOT NULL,       -- 当てられない ID。本体の Worker は、これを知っている要求だけを受ける
  repository TEXT,                    -- 小文字。このリポジトリのまとめのチャンネルに送る。NULL なら login に DM を送る
  login TEXT,
  result TEXT NOT NULL,               -- queued・running・sent か、送れなかった理由（src/flow/core/slack-target.ts）
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  CHECK ((repository IS NULL) <> (login IS NULL))
);
