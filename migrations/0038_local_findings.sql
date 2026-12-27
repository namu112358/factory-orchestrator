-- push の前に手元で突き返された記録（検査とレビュー役。.claude/hooks/push-report.mjs が PR のコメントに書く）を写す表。
-- 手元で直した指摘は CI に出ないので、どの段が何回・何を止めたかを PR をまたいで数えるために残す（queries/local-findings.sql）。
-- ほかの表と違って中身（output）も残す。書く側が秘密の値と手元のパスを伏せ、PR のコメントに載せた文と同じもの。
-- コメントを後から直しても・消しても、ここの行は変わらない（伏せ漏れを消すときは、この表の行も人が消す）。
-- 配る順: 先にこのマイグレーションを当て、その後で Worker を配る。
CREATE TABLE local_findings (
  repository TEXT NOT NULL,
  pr INTEGER NOT NULL,
  clone TEXT NOT NULL,               -- 記録の置き場（セッションのコンテナごとの UUID）
  kind TEXT NOT NULL CHECK (kind IN ('check', 'review')),
  name TEXT NOT NULL,                -- 検査・レビュー役の名前（lint・prereview など）
  verdict TEXT NOT NULL CHECK (verdict IN ('stop', 'pass')),
  head TEXT NOT NULL,                -- 見た commit の短い SHA
  output TEXT NOT NULL,
  at INTEGER NOT NULL,               -- 突き返した時刻
  received_at INTEGER NOT NULL,
  PRIMARY KEY (repository, pr, clone, at, kind, name)
);
