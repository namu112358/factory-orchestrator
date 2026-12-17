-- 人の番の DM の channel と ts を残し、Slack の押しを二重に数えないための鍵の表を作る（Issue #430。docs/runbooks/slack.md）。
-- channel・ts は、送った DM を後から書き換える（chat.update）ために残す。まとめ（digest）と休み（rest）の行は NULL のまま。
-- slack_actions は、押しの鍵（Slack の押しごとの一意の値）を一度だけ数えるための表。文面は入れない。この版では作るだけで、書かない。
--
-- 配る順: 先にこのマイグレーションを当て、その後で Worker を配る（逆にすると、結果を書く UPDATE が列の無い表に当たって落ち、
--   DM は送るが sent の記録が欠ける）。前の版の Worker は新しい列を書かないので、当てた後も書ける。
ALTER TABLE slack_notices ADD COLUMN channel TEXT;
ALTER TABLE slack_notices ADD COLUMN ts TEXT;

CREATE TABLE IF NOT EXISTS slack_actions (
  repository TEXT NOT NULL DEFAULT '',
  key TEXT NOT NULL,
  kind TEXT NOT NULL,
  issue INTEGER,
  at INTEGER NOT NULL,
  PRIMARY KEY (repository, key)
);
