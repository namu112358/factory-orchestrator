-- 分割の案を、管理画面から認めた頼み（docs/design/director.md の「大きい Issue の分割」）。
-- だれがいつ認めたかを残すので、消さない。
-- 配る順: 先にこのマイグレーションを当て、その後で本体の Worker を配る（逆にすると、POST /split だけが落ちる）。
CREATE TABLE IF NOT EXISTS split_approvals (
  id TEXT PRIMARY KEY NOT NULL,       -- 当てられない ID。本体の Worker は、これを知っている要求だけを受ける
  repository TEXT NOT NULL,           -- 小文字
  issue INTEGER NOT NULL,
  plan_id TEXT NOT NULL,              -- 認めた人の画面に出ていた案の番号
  login TEXT NOT NULL,                -- 認めた人（小文字のログイン名）
  result TEXT NOT NULL,               -- queued・running か、結果（src/flow/core/split.ts の SplitApprovalResult）
  created_at INTEGER NOT NULL
);
