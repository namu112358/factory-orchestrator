-- 人と進めるセッションが POST /work で伝えた、今の作業の種類と題（docs/design/worker.md の「POST /work」）。
-- 次の行までの費用（otel_events）がその作業の分になる。1 つのセッションが、作業を替えるたびに 1 行ずつ足す。
-- 会話の中身は入れない。
-- 配る順: どちらが先でもよい。表が無い間、本体の Worker は伝えられた作業を断り、管理画面は作業ごとの費用を出さない。
CREATE TABLE IF NOT EXISTS session_works (
  repository TEXT NOT NULL,
  session_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  kind TEXT NOT NULL,                -- src/dispatch/core/session-work.ts の WORK_KINDS
  title TEXT NOT NULL,
  PRIMARY KEY (session_id, at)
);
