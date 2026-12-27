-- push の前の検査（.claude/hooks/push-check.mjs の typecheck・format:check・lint）を 1 回流すのにかかった時間。通ったときも残す。
-- 検査を足す・外すときに、突き返しが減る分（local_findings）と、毎回待つ分を比べるために残す（queries/local-checks.sql）。
-- local_findings と分けるのは、そちらが突き返しの中身の表で、通った検査の行を足すと、今ある数え方が変わるため。
-- 配る順: 先にこのマイグレーションを当て、その後で Worker を配る。
CREATE TABLE local_checks (
  repository TEXT NOT NULL,
  pr INTEGER NOT NULL,
  clone TEXT NOT NULL,               -- 記録の置き場（セッションのコンテナごとの UUID）
  name TEXT NOT NULL,                -- 検査の名前（package.json のスクリプト）
  verdict TEXT NOT NULL CHECK (verdict IN ('stop', 'pass')),
  head TEXT NOT NULL,                -- 流した commit の短い SHA
  duration_ms INTEGER NOT NULL,      -- 0.1 秒の刻み
  at INTEGER NOT NULL,               -- 終わった時刻
  received_at INTEGER NOT NULL,
  PRIMARY KEY (repository, pr, clone, at, name)
);
