-- Issue の見立てのラベルを Claude API で付ける（docs/design/console.md の「Claude API のキー」・docs/design/worker.md）。
-- 配る順: 先にこのマイグレーションを当て、その後で Worker を配る。

-- 1 つのアカウントに 1 行。口と同じ形で、本体の Worker の公開鍵（fire_port_keys）で暗号にして置く
CREATE TABLE claude_api_keys (
  account TEXT PRIMARY KEY NOT NULL CHECK (account = lower(trim(account)) AND account <> ''),
  key_id TEXT NOT NULL,
  wrapped_key TEXT NOT NULL,
  iv TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  key_tail TEXT NOT NULL,            -- 末尾 4 文字（画面で見分けるため）
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL
);

-- Issue ごとに 1 行。Issue の本文と、AI の答えの全文は残さない
CREATE TABLE issue_label_runs (
  repository TEXT NOT NULL,
  issue INTEGER NOT NULL,
  result TEXT NOT NULL,              -- src/dispatch/core/issue-label.ts の LabelRunResult
  labels TEXT NOT NULL DEFAULT '',   -- AI が選んだラベル（コンマ区切り）
  added TEXT NOT NULL DEFAULT '',    -- そのうち GitHub に付けたもの
  model TEXT,
  calls INTEGER NOT NULL DEFAULT 0,  -- Claude API を呼んだ回数。1 日の上限はこの合計で数える
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  http_status INTEGER,               -- 最後の失敗の HTTP の番号
  called_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (repository, issue)
);

CREATE INDEX issue_label_runs_called ON issue_label_runs (repository, called_at);
