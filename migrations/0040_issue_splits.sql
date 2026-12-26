-- 大きい Issue を分ける案と、認められて作った子の Issue（src/dispatch/split-store.ts）。
-- 案は、認めた後に書き換えられないよう GitHub の本文でなくここに持つ。子の番号は、途中で失敗して流し直しても同じ子を
-- 2 つ作らないために、作るたびに書く。
-- 配る順: 先にこのマイグレーションを当て、その後で Worker を配る。
CREATE TABLE issue_splits (
  repository TEXT NOT NULL,
  issue INTEGER NOT NULL,
  plan_id TEXT NOT NULL,
  run INTEGER NOT NULL,
  plan TEXT NOT NULL,                -- 案の JSON（src/flow/core/split.ts の SplitPlan）
  parent INTEGER,                    -- 子を足す Epic。NULL なら、この Issue を Epic にする
  comment_id INTEGER,                -- 案のコメント。NULL なら、まだ書いていない
  author TEXT,                       -- 案のコメントを書いたアカウント（子も同じアカウントが作る）
  proposed_at INTEGER NOT NULL,
  approved_by TEXT,
  approved_at INTEGER,
  lease_until INTEGER NOT NULL DEFAULT 0, -- 作っている間の印（同じ頼みを並べて流さない）
  finished_at INTEGER,
  PRIMARY KEY (repository, issue, plan_id)
);

CREATE TABLE issue_split_children (
  repository TEXT NOT NULL,
  issue INTEGER NOT NULL,            -- 分けた元の Issue
  plan_id TEXT NOT NULL,
  key TEXT NOT NULL,
  child INTEGER NOT NULL,            -- 作った Issue の番号
  child_id INTEGER NOT NULL,         -- GitHub の id（sub-issue と依存の API が番号でなくこれを求める）
  linked_at INTEGER,                 -- 親・依存・優先度まで付け終えた時刻
  PRIMARY KEY (repository, issue, plan_id, key)
);

CREATE INDEX issue_split_children_child ON issue_split_children (repository, child);
