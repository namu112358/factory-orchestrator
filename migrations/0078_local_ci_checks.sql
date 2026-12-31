-- Local CI（local-ci.json の検査を手元で流したもの）の記録。CI の答えと後で比べるために残す（docs/design/worker.md の「手元の CI の記録」）。
-- 記録はセッションのコンテナと一緒に消えるので、プラグインが PR のコメントに書いたものを写す。検査の出力・コマンド・パスは入れない。
-- local_checks に混ぜないのは、合否の種類が増え、今ある集計（queries/local-checks.sql）の数え方が変わるため。
-- 合否と理由の語を CHECK で縛らないのは、語を足すたびに表の作り直しが要るため（確かめるのは src/ingest/core/local-ci.ts）。
-- 配る順: 先にこのマイグレーションを当て、その後で Worker を配る。
CREATE TABLE local_ci_checks (
  repository TEXT NOT NULL,
  head TEXT NOT NULL,                -- 流した commit の SHA（省かない形）
  check_id TEXT NOT NULL,            -- 宣言の検査の id
  at INTEGER NOT NULL,               -- 流し終わった時刻。同じ回の検査は、どれも同じ
  clone TEXT NOT NULL,               -- 記録の置き場（セッションのコンテナごとの UUID）
  pr INTEGER NOT NULL,               -- 最初に届いた PR
  base TEXT,                         -- 土台の commit の SHA。分からなければ NULL
  complete INTEGER NOT NULL,         -- 宣言した検査を全部流した回なら 1
  verdict TEXT NOT NULL,             -- pass・fail・void（道具の版の違いなどで、どちらとも数えない）
  reasons TEXT NOT NULL,             -- void の理由の種類（JSON の配列）
  duration_ms INTEGER NOT NULL,
  tools TEXT NOT NULL,               -- 使った道具の名前と版（JSON の配列。版は、読めなければ null）
  jobs TEXT NOT NULL,                -- 同じ検査をする CI のジョブの名前（JSON の配列）
  received_at INTEGER NOT NULL,
  PRIMARY KEY (repository, head, check_id, at, clone)
);
