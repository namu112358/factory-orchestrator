-- 人の番から自動の流れに戻る条件を、出る理由ごとに決める（Issue #126。docs/holds.md）。
--
-- 配る順: このマイグレーションを先に当て、その後で Worker を配る。
--   新しい Worker は、することの記録（director_actions）に comment（Issue にコメントを書く）を、書き込みの結果（github_writes）に
--   comment を書き、移りの記録（turn_transitions）に hold の列を書く。当てる前の D1 に配ると、それらの書き込みが CHECK・列の欠けで
--   落ち、指揮の送り待ちの記録が D1 に書けずに残り続ける（受け口は動くが、記録が遅れる）。
--   前の Worker は、足した列を書かず comment も作らないので、当てた後の D1 でもそのまま動く。

-- 1. 移りの記録: 人待ちに入った移りの理由（src/core/hold.ts の HoldReason。人待ちでない移り・前からある行は NULL）
ALTER TABLE turn_transitions ADD COLUMN hold TEXT;

-- 2. することの記録に、comment（Issue にコメントを書く。人が needs:* を外しても戻らなかった理由。R7）を足し、その種類を残す。
-- SQLite は CHECK を変えられないので、表を作り直す。今ある行は、そのまま写す（列・値・索引は前と同じ。note は NULL）。
CREATE TABLE director_actions_next (
  id TEXT PRIMARY KEY,
  issue INTEGER NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('fire', 'label', 'ready', 'comment')),
                                     -- fire: Routine の起動を頼む・label: ラベルを写す・ready: PR を Ready にする
                                     -- comment: Issue にコメントを書く
  run INTEGER,                       -- fire の回の番号
  job TEXT,                          -- fire の仕事（implement・refine・fix・rereview）
  label_add TEXT,                    -- label で付けるラベル（JSON の配列）
  label_remove TEXT,                 -- label で外すラベル（JSON の配列）
  shadow INTEGER NOT NULL CHECK (shadow IN (0, 1)), -- 1: 影（送っていない）・0: 送る口に渡した
  reason TEXT NOT NULL,              -- turn_transitions の reason と同じ
  delivery_id TEXT,                  -- 元の配送の ID（関門・期限切れは NULL）
  at INTEGER NOT NULL,               -- 決めた時刻
  processed_at INTEGER,              -- 指揮が処理した時刻
  pr INTEGER,                        -- ready の PR の番号
  sha TEXT,                          -- ready の PR の頭の commit
  owner TEXT,                        -- 起動の依頼の回の持ち主（0022_owners.sql）
  note TEXT                          -- comment の種類（no-auto・no-signal。本文は残さない）
);

INSERT INTO director_actions_next
  (id, issue, type, run, job, label_add, label_remove, shadow, reason, delivery_id, at, processed_at,
   pr, sha, owner)
SELECT id, issue, type, run, job, label_add, label_remove, shadow, reason, delivery_id, at, processed_at,
   pr, sha, owner
FROM director_actions;

DROP TABLE director_actions;

ALTER TABLE director_actions_next RENAME TO director_actions;

CREATE INDEX director_actions_issue ON director_actions (issue, at);

-- 3. 書き込みの結果に、comment（Issue にコメントを書いた）を足す。表を作り直す（列・値・索引は前と同じ）。
CREATE TABLE github_writes_next (
  id TEXT PRIMARY KEY,
  issue INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('label', 'ready', 'comment')),
                                     -- label: status:* の写し・ready: PR を Ready for Review にする・comment: Issue にコメントを書く
  seq INTEGER,                       -- label の写しの番号（指揮が Issue ごとに付けたもの）
  pr INTEGER,                        -- ready の PR の番号
  sha TEXT,                          -- ready の PR の頭の commit
  result TEXT NOT NULL CHECK (result IN ('written', 'unchanged', 'stale', 'retry', 'gave-up')),
  http_status INTEGER,               -- 最後に受けた GitHub の応答の状態（呼ぶ前に決まったとき・通信の失敗は NULL）
  graphql_error_type TEXT,           -- GraphQL の答えの最初の誤りの type（無ければ NULL）
  graphql_error_message TEXT,        -- GraphQL の答えの最初の誤りの message の先頭 200 文字（無ければ NULL）
  attempts INTEGER NOT NULL,         -- キューから受け取った回数（1 から）
  at INTEGER NOT NULL                -- 結果が決まった時刻
);

INSERT INTO github_writes_next
  (id, issue, kind, seq, pr, sha, result, http_status, graphql_error_type, graphql_error_message,
   attempts, at)
SELECT id, issue, kind, seq, pr, sha, result, http_status, graphql_error_type, graphql_error_message,
   attempts, at
FROM github_writes;

DROP TABLE github_writes;

ALTER TABLE github_writes_next RENAME TO github_writes;

CREATE INDEX github_writes_issue ON github_writes (issue, at);
