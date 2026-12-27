-- ラベル付けの追加の指示とモデルを、管理画面でリポジトリごとに変える（docs/design/console.md の「ラベル付けの指示」「ラベル付けのモデル」）。
-- 配る順: どちらが先でもよい。表が無い間は、共通の基準だけで付け、管理画面は指示とモデルの変更だけを断る。

-- 直すたびに 1 行足し、いちばん新しい行を使う。前の行を残すので、前の指示に戻せる
CREATE TABLE IF NOT EXISTS label_instructions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repository TEXT NOT NULL CHECK (repository = lower(repository)),
  instructions TEXT NOT NULL,        -- 空は、追加の指示なし
  changed_by TEXT NOT NULL,
  changed_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS label_instructions_repository ON label_instructions (repository, id);

-- だれが、いつ、どのリポジトリのラベル付けのモデル（台帳の settings の ISSUE_LABEL_MODEL）を変えたか
CREATE TABLE IF NOT EXISTS label_model_changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repository TEXT NOT NULL,
  from_model TEXT,                   -- NULL は、台帳に設定が無かった
  to_model TEXT NOT NULL,
  changed_by TEXT NOT NULL,
  changed_at INTEGER NOT NULL
);
