-- サブエージェントが何の役で動いたかと、Bash のコマンドが何をしていたか（docs/design/worker.md の「役とコマンドの種類の記録」）。
-- 手元のフックが PR のコメントに書いた表から、一覧の語と ID だけを写す。コマンドの本文・引数・パス・プロンプトは残さない。
-- 語を CHECK で縛らないのは、一覧に語を足すたびに表の作り直しが要るため（確かめるのは src/ingest/core/findings.ts）。
-- 配る順: 先にこのマイグレーションを当て、その後で Worker を配る。
CREATE TABLE local_activities (
  repository TEXT NOT NULL,
  pr INTEGER NOT NULL,               -- 最初に届いた PR
  clone TEXT NOT NULL,               -- 記録の置き場（セッションのコンテナごとの UUID）
  kind TEXT NOT NULL CHECK (kind IN ('agent', 'bash')),
  id TEXT NOT NULL,                  -- otel_events の属性と結ぶ ID。agent なら agent_id、bash なら tool_use_id
  word TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  PRIMARY KEY (repository, kind, id)
);
