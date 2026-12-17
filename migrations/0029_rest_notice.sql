-- Slack の知らせ（slack_notices）の kind に 'rest' を足す（Issue #326。docs/slack.md）。
-- 'rest' は、持ち主の口のアカウントがどれも使用量の上限で休みになったときの、持ち主への 1 回の DM。特定の Issue に属さないので
-- issue は NULL（列は 0018 から NULL 可）。id は account-rest:<持ち主>:<全部休みに入った時刻>（core/account-rest.ts の restNoticeId）。
--
-- SQLite は CHECK を ALTER で変えられないので、0025_repository.sql と同じく _next の表を作って移し替える。
-- 主キー（repository, id）・索引（slack_notices_issue・slack_notices_kind）・移る間の一意の索引（slack_notices_single）を
-- 元どおりに作る。slack_notices_single は migrations-next/0026_repository_split.sql が消す（0026 はこのファイルを作り直さない）。
-- 0026 をこのファイルより先に当てた後なら、最後の slack_notices_single の文は流さない（手で消す）。
--
-- 番号: 0026 は migrations-next/0026_repository_split.sql に取ってあるので、続きの 0029 にする。
--
-- 配る順: 先にこのマイグレーションを当て、その後で Worker を配る（逆にすると、配った Worker の kind 'rest' の書き込みが
--   CHECK で落ちる）。前の版の Worker は 'rest' を書かないので、当てた後も書ける。
-- 当て直し: 落ちた後に流し直せるよう、作り直しの途中の表と索引は IF EXISTS・IF NOT EXISTS で書く。
DROP TABLE IF EXISTS slack_notices_next;
CREATE TABLE slack_notices_next (
  repository TEXT NOT NULL DEFAULT '',
  id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('dm', 'digest', 'rest')),
  issue INTEGER,
  count INTEGER,
  slack_id TEXT,
  reason TEXT,
  result TEXT CHECK (result IN ('sent', 'skipped', 'retry', 'gave-up')),
  detail TEXT,
  http_status INTEGER,
  slack_error TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  lease_until INTEGER,
  at INTEGER NOT NULL,
  PRIMARY KEY (repository, id)
);

INSERT INTO slack_notices_next
  (repository, id, kind, issue, count, slack_id, reason, result, detail, http_status, slack_error,
   attempts, lease_until, at)
SELECT repository, id, kind, issue, count, slack_id, reason, result, detail, http_status, slack_error,
       attempts, lease_until, at
FROM slack_notices;

DROP TABLE slack_notices;
ALTER TABLE slack_notices_next RENAME TO slack_notices;

CREATE INDEX IF NOT EXISTS slack_notices_issue ON slack_notices (repository, issue, at);
CREATE INDEX IF NOT EXISTS slack_notices_kind ON slack_notices (kind, at);
CREATE UNIQUE INDEX IF NOT EXISTS slack_notices_single ON slack_notices (id);
