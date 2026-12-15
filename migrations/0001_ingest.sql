-- 受け口（POST /github・POST /signal）が残す記録。本文・コメントの文・タイトルは残さない。
-- 時刻はすべて UNIX 時刻のミリ秒（src/core/ の時刻とそろえる）。

-- GitHub の出来事。配送の ID ごとに 1 行（同じ配送が 2 回届いても 1 行）
CREATE TABLE github_events (
  delivery_id TEXT PRIMARY KEY,      -- X-GitHub-Delivery
  event TEXT NOT NULL,               -- X-GitHub-Event（issues・pull_request・check_run など）
  action TEXT,                       -- 本文の action（labeled・opened・completed など）
  issue INTEGER,                     -- Issue の番号
  pr INTEGER,                        -- PR の番号
  label TEXT,                        -- 付けた・外したラベルの名前
  check_name TEXT,                   -- チェックの名前
  check_conclusion TEXT,             -- チェックの結論（success・failure など）
  review_state TEXT,                 -- レビューの種類（approved・changes_requested・commented）
  merged INTEGER CHECK (merged IN (0, 1)), -- PR を閉じた出来事で、マージされたか
  sender TEXT,                       -- 送った人のログイン名
  received_at INTEGER NOT NULL       -- 受けた時刻
);

CREATE INDEX github_events_issue ON github_events (issue, received_at);
CREATE INDEX github_events_pr ON github_events (pr, received_at);

-- セッションの知らせ（.claude/hooks/notify.mjs が送る）。届いたものをすべて残す
CREATE TABLE session_signals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('alive', 'waiting', 'denied', 'stop', 'end')),
  session_id TEXT NOT NULL,          -- Claude Code のセッションの ID
  hook TEXT NOT NULL,                -- フックの名前（PostToolUse・Stop など）
  tool TEXT,                         -- 道具の名前（PostToolUse・PermissionDenied だけ）
  issue INTEGER,                     -- Issue の番号（Routine の環境にあるときだけ）
  round INTEGER,                     -- 回（Routine の環境にあるときだけ）
  at INTEGER NOT NULL,               -- 送った時刻
  received_at INTEGER NOT NULL       -- 受けた時刻
);

CREATE INDEX session_signals_session ON session_signals (session_id, at);
CREATE INDEX session_signals_issue ON session_signals (issue, at);

-- タスク。Issue の出来事を受けるたびに、その時点の種類・リスク・難しさのラベルを写す（接頭辞を外した値。無ければ NULL）
CREATE TABLE tasks (
  delivery_id TEXT PRIMARY KEY REFERENCES github_events (delivery_id),
  issue INTEGER NOT NULL,
  type TEXT,                         -- type:* の値（feat・fix など）
  risk TEXT,                         -- risk:* の値（low・mid・high）
  difficulty TEXT,                   -- difficulty:* の値（low・mid・high）
  received_at INTEGER NOT NULL       -- 受けた時刻（github_events と同じ）
);

CREATE INDEX tasks_issue ON tasks (issue, received_at);
