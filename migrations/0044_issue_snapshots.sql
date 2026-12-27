-- 管理画面の「今の状況」が読む、開いている Issue の控え（docs/design/console.md の「今の状況」）。
-- 配る順: 先にこのマイグレーションを当て、その後で Worker を配る。表が無い間、本体の Worker は控えを置かず（記録に出すだけ）、
-- 管理画面の「今の状況」だけが読めない。

-- 1 つのリポジトリに 1 行で、毎時上書きする（履歴は残さない）。Issue の数だけ行を書かないよう、JSON で持つ。
-- Issue の題が入る（本文とコメントは入れない）
CREATE TABLE IF NOT EXISTS issue_snapshots (
  repository TEXT PRIMARY KEY NOT NULL,
  snapshot TEXT NOT NULL CHECK (json_valid(snapshot)),  -- src/flow/core/issue-snapshot.ts の IssueSnapshot
  read_at INTEGER NOT NULL
);
