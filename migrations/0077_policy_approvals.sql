-- 管理画面で承認した方針（docs/design/console.md の「方針の案」）。text は policy_proposals からの写しで、GitHub の文が替わっても書き換えない。
-- だれが何を認めたかの記録なので、台帳から外したリポジトリの分も含めて、行は消さない。
-- 配る順: 先にこのマイグレーションを当て、その後で管理画面の Worker を配る。
CREATE TABLE IF NOT EXISTS policy_approvals (
  id TEXT PRIMARY KEY NOT NULL,      -- 当てられない ID（UUID）
  repository TEXT NOT NULL,          -- 小文字
  issue INTEGER NOT NULL,
  text TEXT NOT NULL,
  approved_by TEXT NOT NULL,         -- 押した人のログイン名（小文字）
  approved_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,                -- 人が取り消したか、同じ Issue の新しい案を承認した時刻
  revoked_by TEXT
);

CREATE INDEX IF NOT EXISTS policy_approvals_issue ON policy_approvals (repository, issue);
