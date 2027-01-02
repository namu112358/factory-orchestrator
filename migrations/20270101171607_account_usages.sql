-- 回から届いた、Claude のアカウントの使用量の最新値（docs/design/routines.md の「アカウントの使用量を残す」。書くのは src/dispatch/account-usage.ts）。
-- 枠の名前を CHECK で縛らないのは、語を足すたびに表の作り直しが要るため（確かめるのは src/dispatch/core/account-usage.ts）。
-- WITHOUT ROWID にしない: 毎時の readRowids（src/d1/d1-usage.ts）が、全部の表の rowid を 1 つの batch で読む。
-- 時刻は UNIX 時刻のミリ秒。
-- 配る順: どちらが先でもよい（表が無い間は、POST /usage が 503 を返すだけで、回は止まらない）。
CREATE TABLE IF NOT EXISTS account_usages (
  repository TEXT NOT NULL,          -- owner/name（小文字）
  owner TEXT NOT NULL,               -- 起動した口の持ち主のログイン名（小文字）。既定の口は ''
  account TEXT NOT NULL,             -- 口の値の account（小文字）
  usage_window TEXT NOT NULL,        -- five_hour・seven_day
  utilization REAL NOT NULL,         -- 使った割合（0〜1）
  resets_at INTEGER NOT NULL,
  read_at INTEGER NOT NULL,          -- Worker が受けた時刻
  PRIMARY KEY (repository, owner, account, usage_window)
);
