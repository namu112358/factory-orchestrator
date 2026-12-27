-- Claude API のキーを、アカウントに複数置く（docs/design/console.md の「Claude API のキー」）。
-- 配る順: 先にこのマイグレーションを当て、その後で Worker を配る。前の表（claude_api_keys）は、配り終えるまで前の版が読むので残す。
CREATE TABLE IF NOT EXISTS claude_keys (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account TEXT NOT NULL CHECK (account = lower(trim(account)) AND account <> ''),
  rank INTEGER NOT NULL,             -- 小さいほうから使う
  key_id TEXT NOT NULL,
  wrapped_key TEXT NOT NULL,
  iv TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  key_tail TEXT NOT NULL,            -- 末尾 4 文字（画面で見分けるため）
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL,
  used_at INTEGER,                   -- 最後に答えが返った時刻
  failure TEXT,                      -- 使えなかった理由（src/dispatch/core/claude-keys.ts の KeyFailure）。次に使えたら消す
  failed_status INTEGER,
  failed_at INTEGER,
  rest_until INTEGER,                -- この時刻まで、ほかのキーを先に使う
  UNIQUE (account, key_tail)
);

INSERT OR IGNORE INTO claude_keys
  (account, rank, key_id, wrapped_key, iv, ciphertext, key_tail, updated_at, updated_by)
SELECT account, 0, key_id, wrapped_key, iv, ciphertext, key_tail, updated_at, updated_by
FROM claude_api_keys;

-- どのキーで答えたか（末尾 4 文字）
ALTER TABLE issue_label_runs ADD COLUMN key_tail TEXT;
ALTER TABLE label_reviews ADD COLUMN key_tail TEXT;
