-- 2 体で実装した回の結果（`/done` の任意の項目 `pair`）。1 体の PR と、費用・直しの回数・戻された数を比べる（queries/pair-quality.sql）。
-- 語の列に CHECK を付けない。語を足すたびに、表の作り直しが要るため（語は src/dispatch/core/pair.ts で縛る）。
-- 配る順: 先にこのマイグレーションを当て、その後で本体の Worker を配る（逆にすると、pair の付いた終わりの記録を書けない）。
CREATE TABLE IF NOT EXISTS pair_runs (
  repository TEXT NOT NULL,
  issue INTEGER NOT NULL,
  run INTEGER NOT NULL,
  result TEXT NOT NULL,   -- unreadable は、pair は付いていたが読めなかった
  reason TEXT,            -- 無いか、知らない語だったら NULL
  minutes INTEGER,        -- 2 体を始めてから 1 体に決まるまでの分。無いか、形が合わなければ NULL
  received_at INTEGER NOT NULL,
  PRIMARY KEY (repository, issue, run)
);
