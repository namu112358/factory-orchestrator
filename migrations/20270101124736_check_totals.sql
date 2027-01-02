-- CI の時間の合計（docs/design/records.md の「CI の時間の合計」）。check_results の古い行を消しても、queries/ci-runner-time.sql の答えを変えないために残す。
-- 配る順: 先にこのマイグレーションを当て、その後で本体の Worker を配る。表が空の間、問い合わせの答えは今までと同じ。
-- check_results の行を消した後は、3 つの表を作り直せない。消さない。

-- PR の番号で引くので、主キーは pr を day より先に置く
CREATE TABLE IF NOT EXISTS check_day_totals (
  repository TEXT NOT NULL,
  pr INTEGER NOT NULL,
  day TEXT NOT NULL,                 -- チェックの終わった日（UTC。'YYYY-MM-DD'）
  ms INTEGER NOT NULL,               -- 丸めの差が出ないように、分にせずに持つ
  PRIMARY KEY (repository, pr, day)
);

CREATE TABLE IF NOT EXISTS check_first_ends (
  repository TEXT NOT NULL,
  pr INTEGER NOT NULL,
  sha TEXT NOT NULL,
  completed_at INTEGER NOT NULL,     -- 合否（success・failure）のある、最初の check の終わり
  PRIMARY KEY (repository, pr, sha)
);

-- 上の 2 つに入れたチェックの控え。消した行がもう一度届いても、2 回数えないため
CREATE TABLE IF NOT EXISTS check_totaled (
  id INTEGER PRIMARY KEY             -- check_results の id
);
