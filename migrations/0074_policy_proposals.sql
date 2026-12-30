-- Issue のコメントに書かれた方針の案の写し（docs/design/console.md の「方針の案」）。元は GitHub のコメントで、書き直すとここも替わる。
-- 配る順: 先にこのマイグレーションを当て、その後で本体の Worker、管理画面の Worker の順に配る。
CREATE TABLE IF NOT EXISTS policy_proposals (
  repository TEXT NOT NULL,
  comment_id INTEGER NOT NULL,       -- 大きいほど新しい案
  issue INTEGER NOT NULL,
  text TEXT,                         -- 印と末尾の署名を除いた原文。今は案の形でない・消えたコメントなら NULL
  author TEXT,                       -- 書いた人のログイン名
  updated_at INTEGER NOT NULL,       -- GitHub の更新の時刻。これより古い中身では上書きしない
  deleted_at INTEGER,                -- コメントが消えた出来事を受けた時刻。入った後は書き換えない
  PRIMARY KEY (repository, comment_id)
);
