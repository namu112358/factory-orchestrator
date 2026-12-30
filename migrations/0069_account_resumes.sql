-- 休みの Claude のアカウントを、管理画面から再開した記録（docs/design/console.md の「休みのアカウントを再開する」）。
-- だれがいつ押したかを残すので、消さない。
-- 配る順: 先にこのマイグレーションを当て、その後で本体の Worker、管理画面の Worker の順に配る。
CREATE TABLE IF NOT EXISTS account_resumes (
  id TEXT PRIMARY KEY NOT NULL,       -- 当てられない ID。本体の Worker は、これを知っている要求だけを受ける
  repository TEXT NOT NULL,           -- 小文字
  owner TEXT NOT NULL,                -- 押した人で、起動用 API の持ち主（小文字のログイン名）
  account TEXT NOT NULL,              -- 再開する Claude のアカウントの名前（小文字）
  result TEXT NOT NULL,               -- queued・running か、結果（src/flow/core/account-resume.ts の ResumeResult）
  created_at INTEGER NOT NULL
);
