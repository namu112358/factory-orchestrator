-- 同時に進める Issue の数を、人が自分の分だけ選んだもの（docs/design/console.md の「自分の数を選ぶ」）。
-- 書くのは管理画面の Worker、読むのは本体の Worker。行が無い人は、リポジトリの数（台帳の settings の WIP_LIMIT_*）で動く。
-- 配る順: どちらが先でもよい。表が無い間、管理画面はこの変更だけを断り、本体の Worker はリポジトリの数で動く。
CREATE TABLE IF NOT EXISTS owner_limits (
  repository TEXT NOT NULL,    -- 小文字
  login TEXT NOT NULL,         -- 小文字
  kind TEXT NOT NULL,          -- src/dispatch/core/slot.ts の SlotKind
  max_issues INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (repository, login, kind)
);
