-- PR の危なさの判定の記録（docs/design/worker.md の「PR の危なさの判定」）。commit ごとに 1 行。
-- 配る順: 先にこのマイグレーションを当て、その後で本体の Worker を配る。
CREATE TABLE IF NOT EXISTS pull_risk_runs (
  repository TEXT NOT NULL,
  pr INTEGER NOT NULL,
  sha TEXT NOT NULL,                  -- 判定した頭の commit
  result TEXT NOT NULL,               -- src/dispatch/core/pull-risk.ts の RiskRunResult
  level TEXT,                         -- critical・severe・moderate・minor。判定できていなければ NULL
  source TEXT,                        -- claude（読んで決めた）・rule（読ませずに決めた）・kept（前の commit の段のまま）
  reasons TEXT CHECK (reasons IS NULL OR json_valid(reasons)),  -- 理由の文の配列。PR の中身を含みうる（食い違いを人が見るため）
  model TEXT,
  key_tail TEXT,
  reads INTEGER NOT NULL DEFAULT 0,   -- 読んだファイルの数
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  http_status INTEGER,                -- 最後の失敗の番号
  runs INTEGER NOT NULL DEFAULT 0,   -- Claude に聞く判定を始めた回数（受け直しも数える）。上限はこの数で見る
  ran_at INTEGER,                  -- 最後に聞き始めた時刻
  cost_micros INTEGER NOT NULL DEFAULT 0,  -- Claude の費用（100 万分の 1 ドル。単価からの計算）。聞いている間と、答えが届かなかったときは、多めの見積もり
  asked_at INTEGER NOT NULL,          -- 初めに判定を始めた時刻。続けて push したときの、commit の前後が分かる
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (repository, pr, sha)
);
-- 1 日の上限を見るたびに、表をぜんぶ読まないように
CREATE INDEX IF NOT EXISTS pull_risk_runs_ran ON pull_risk_runs (ran_at);
