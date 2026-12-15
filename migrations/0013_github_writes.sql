-- 書き込みの結果を残す（Issue #62 の D）。0012 は、並んで進む別の変更（#48）のために空けている。
--
-- GitHub への写しのキューの受け手が、ラベルの写し・PR を Ready にする書き込みを 1 回受けるたびに 1 行を書く
-- （同じ Issue の別の写しを書いている間に後回しにした受け取り・影で捨てた受け取りは残さない）。
-- 本文・秘密の値・トークンは残さない。新しい表なので、今ある行には触らない。
CREATE TABLE github_writes (
  id TEXT PRIMARY KEY,
  issue INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('label', 'ready')), -- label: status:* の写し・ready: PR を Ready for Review にする
  seq INTEGER,                       -- label の写しの番号（指揮が Issue ごとに付けたもの）
  pr INTEGER,                        -- ready の PR の番号
  sha TEXT,                          -- ready の PR の頭の commit
  result TEXT NOT NULL CHECK (result IN ('written', 'unchanged', 'stale', 'retry', 'gave-up')),
                                     -- written: 書いた・unchanged: 書くまでもなかった（もう Ready）
                                     -- stale: 古い頼み・古い写しなので何もしなかった・retry: 遅らせて受け直す
                                     -- gave-up: あきらめた（やり直しても無駄な応答・受け直しの上限・設定の欠け）
  http_status INTEGER,               -- 最後に受けた GitHub の応答の状態（呼ぶ前に決まったとき・通信の失敗は NULL）
  graphql_error_type TEXT,           -- GraphQL の答えの最初の誤りの type（無ければ NULL）
  graphql_error_message TEXT,        -- GraphQL の答えの最初の誤りの message の先頭 200 文字（無ければ NULL）
  attempts INTEGER NOT NULL,         -- キューから受け取った回数（1 から）
  at INTEGER NOT NULL                -- 結果が決まった時刻
);

CREATE INDEX github_writes_issue ON github_writes (issue, at);
