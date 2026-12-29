-- 管理画面にログインした人が、GitHub で Admin の権限を持つリポジトリ（docs/design/console.md の「だれが何をできるか」）。
-- 配る順: 先にこのマイグレーションを当て、その後で管理画面の Worker を配る。列が無い間、新しい管理画面はログインを断る。
-- 前の版が書いた行は空のまま（管理する権限が無いものとして扱い、ログインし直すと入る）
ALTER TABLE console_views ADD COLUMN admin_repositories TEXT NOT NULL DEFAULT '[]'
  CHECK (json_valid(admin_repositories));   -- 小文字の `持ち主/名前` の並び（repositories の一部）
