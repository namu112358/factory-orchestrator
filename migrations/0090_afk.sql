-- 人が離れている間（AFK。docs/design/director.md の「人が離れている間（AFK）」）。1 人 1 行で、次に始めると上書きする（前の期間は残さない）。
-- 人の状態なので、リポジトリの列は持たない（同じ D1 を使うすべてのリポジトリに効く）。
-- 時刻は UNIX 時刻のミリ秒。
-- 配る順: どちらが先でもよい（表が無い間は、だれも AFK でないものとして動く）。
CREATE TABLE IF NOT EXISTS afk (
  login TEXT PRIMARY KEY NOT NULL,    -- 小文字のログイン名
  since INTEGER NOT NULL,
  until INTEGER,                      -- 終わりの予定。NULL は、終わったと伝えるまで続く
  ended_at INTEGER                    -- 終わったと伝えた時刻。NULL は、まだ伝えていない
);
