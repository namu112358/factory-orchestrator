-- 第三者役の判定（review_thread_judgments）を、別の AI が毎週判定し直した結果（docs/design/worker.md の「判定の週ごとの見直し」）。
-- 配る順: 先にこのマイグレーションを当て、その後で本体の Worker を配る。

-- 今入れるのは picked の行だけで、batch から後の列は、見直しをする受け手（Issue #1935 の続き）が埋める。後で列を足すと、マイグレーションの
-- 承認がもう 1 回要るので、先に置く。
-- 理由の文を残すので、控えと同じく 90 日で消す（src/reconcile/judgments.ts）
CREATE TABLE IF NOT EXISTS review_thread_reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repository TEXT NOT NULL,           -- judged_at までの 5 つで、見直す控え（review_thread_judgments の行）を指す
  thread TEXT NOT NULL,
  sha TEXT NOT NULL,
  last_reply INTEGER NOT NULL,
  judged_at INTEGER NOT NULL,         -- 判定し直すと、控えの行が置き替わる。見直しの途中で替わったものを、取り違えない
  week INTEGER NOT NULL,              -- 判定した週の始まり（日本時間の月曜の 0 時）
  closed INTEGER NOT NULL CHECK (closed IN (0, 1)),  -- 1: 閉じた（影なら、閉じるはずだった）・0: 閉じないと判定した。見直す AI には見せない
  state TEXT NOT NULL,                -- picked（選んだ）・asked（頼んだ）・reviewed（見直した）・undecided（どの方法でも判定できなかった）
  batch TEXT,                         -- まとめて頼んだ印
  verdict TEXT,                       -- close（閉じてよい）・keep（開けておく）・unknown（判断できない）。見直していなければ NULL
  reason TEXT,                        -- 残さなかった文は NULL
  reason_dropped TEXT,                -- 理由の文を残さなかったわけ
  failure TEXT,                       -- 判定できなかった理由。unreadable: 残さなかった文を読み直せず、AI に聞かずに unknown にした
  guide TEXT,                         -- 見直しの手順の版（渡した文の SHA-256 の頭）
  reviewed_by TEXT,                   -- routine・claude。AI に聞いていなければ NULL
  model TEXT,                         -- Routine では分からないので NULL
  same_model INTEGER,                 -- 判定した役と同じモデルか。1: 同じ（どちらも Routine なら、選べないので同じとみなす）・0: 別・NULL: 分からない
  picked_at INTEGER NOT NULL,
  asked_at INTEGER,
  reviewed_at INTEGER,
  UNIQUE (repository, thread, sha, last_reply, judged_at)
);

-- 控えと同じく、台帳から外したリポジトリの分を、行と一緒に消す（0072_review_thread_judgments.sql）
CREATE TRIGGER IF NOT EXISTS review_thread_reviews_removed AFTER DELETE ON repositories
BEGIN
  DELETE FROM review_thread_reviews WHERE lower(repository) = lower(OLD.repository);
END;
