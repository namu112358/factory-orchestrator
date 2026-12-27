-- 管理画面から、見るリポジトリの動かし方（mode）を切り替える（Issue #858。docs/design/console.md の「動かし方を切り替える」）。
-- 配る順: どちらが先でもよい。表が無い間、係の Worker は様子を置かず（記録に出すだけ）、管理画面は切り替えを断る。

-- 係の Worker が毎時置く、自分の様子（1 つのアカウントに 1 行）。管理画面は係の Worker の設定を読めないので、
-- live にする前の確かめ（鍵の抜けなど）に、これを出す。facts は JSON（秘密の値は入れない。置いてあるかどうかと、App に足りない権限の名前）
CREATE TABLE IF NOT EXISTS worker_status (
  account TEXT PRIMARY KEY NOT NULL CHECK (account = lower(trim(account)) AND account <> ''),
  facts TEXT NOT NULL,
  checked_at INTEGER NOT NULL
);

-- だれが、いつ、どのリポジトリの mode を切り替えたか
CREATE TABLE IF NOT EXISTS repository_mode_changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repository TEXT NOT NULL,
  from_mode TEXT NOT NULL,
  to_mode TEXT NOT NULL CHECK (to_mode IN ('shadow', 'live', 'paused')),
  changed_by TEXT NOT NULL,
  changed_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS repository_mode_changes_at ON repository_mode_changes (changed_at);
