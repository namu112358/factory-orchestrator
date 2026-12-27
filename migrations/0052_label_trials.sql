-- ラベル付けの指示とモデルを、保存する前に過去の Issue で試した記録（docs/design/console.md の「過去の Issue で試す」）。
-- 配る順: 先にこのマイグレーションを当て、その後で本体の Worker、管理画面の Worker の順に配る。
CREATE TABLE IF NOT EXISTS label_trials (
  id TEXT PRIMARY KEY NOT NULL,       -- 当てられない ID。本体の Worker は、これを知っている要求だけを受ける
  repository TEXT NOT NULL,           -- 小文字
  instructions TEXT NOT NULL,
  models TEXT NOT NULL,               -- コンマでつなぐ
  result TEXT NOT NULL,               -- queued・running・done か、試せなかった理由（src/flow/core/label-trial.ts の TrialResult）
  answers TEXT CHECK (answers IS NULL OR json_valid(answers)),  -- Issue の題が入る（本文と AI の答えの全文は入れない）
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS label_trials_created ON label_trials (repository, created_at);
