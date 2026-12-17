-- Issue にコメントを書いた結果（refined-interactive のときに係が書く決まった文。Issue #332。docs/design/director.md）。
-- status_writes と同じく、github_writes の kind は CHECK で label・ready に限られるので、別の表にした。
-- run は、書いた回（同じ Issue・回では 1 回だけ書く）。本文・秘密の値は残さない。
-- 配る順: 先にこのマイグレーションを当て、その後で Worker を配る（表が無くても、コメントは書くが、結果と重複の確かめは残らない）。
CREATE TABLE comment_writes (
  repository TEXT NOT NULL DEFAULT '',
  id TEXT NOT NULL,
  issue INTEGER NOT NULL,
  run INTEGER NOT NULL,
  result TEXT NOT NULL CHECK (result IN ('written', 'unchanged', 'stale', 'retry', 'gave-up')),
  http_status INTEGER,
  attempts INTEGER NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (repository, id)
);

CREATE INDEX comment_writes_issue ON comment_writes (repository, issue, run, at);
