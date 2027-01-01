-- D1 の大きさの履歴（上限の 10 GB に近づいたことに気付くため。書くのは src/d1/d1-size.ts）。UTC の日付ごとに 1 行で、毎時の仕事が書き直す。
-- D1 は全部の Worker とリポジトリで 1 つなので、どちらの列も持たない（持たせると、同じ大きさの行が重なる）。
-- WITHOUT ROWID にしない: 毎時の readRowids（src/d1/d1-usage.ts）が、全部の表の rowid を 1 つの batch で読む。
-- 時刻は UNIX 時刻のミリ秒。
-- 配る順: どちらが先でもよい（表が無い間は、大きさを残せないことをログに書き、毎時のほかの仕事は続ける）。
CREATE TABLE IF NOT EXISTS d1_sizes (
  day TEXT PRIMARY KEY NOT NULL,      -- YYYY-MM-DD（UTC）
  size INTEGER NOT NULL,              -- バイト
  read_at INTEGER NOT NULL
);
