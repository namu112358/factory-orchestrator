-- 判定の見直しの 2 段目（閉じた役の理由と、後で起きたことを見せて、判定が妥当だったかの結論を出す。docs/design/worker.md の「見直しの結論」）。
-- 配る順: 先にこのマイグレーションを当て、その後で本体の Worker を配る。前に見直した行は NULL のままで、配った後に結論を付ける。

ALTER TABLE review_thread_reviews ADD COLUMN agreed INTEGER;                -- 見直しの答えが、閉じたかどうかと一致したか。1・0。見直しが「判断できない」なら NULL
ALTER TABLE review_thread_reviews ADD COLUMN conclusion_state TEXT;         -- asked（頼んだ）・concluded（結論を出した）・undecided（どの方法でも出せなかった）。まだなら NULL
ALTER TABLE review_thread_reviews ADD COLUMN conclusion_batch TEXT;         -- まとめて頼んだ印
ALTER TABLE review_thread_reviews ADD COLUMN conclusion TEXT;               -- valid（妥当）・doubtful（疑わしい）・unknown（判断できない）。閉じなかった判定では、開けておいたことについて
ALTER TABLE review_thread_reviews ADD COLUMN conclusion_reason TEXT;        -- 残さなかった文は NULL
ALTER TABLE review_thread_reviews ADD COLUMN conclusion_reason_dropped TEXT;
ALTER TABLE review_thread_reviews ADD COLUMN conclusion_failure TEXT;       -- 結論を出せなかった理由。unreadable: 残さなかった文を読み直せず、AI に聞かずに unknown にした
ALTER TABLE review_thread_reviews ADD COLUMN conclusion_guide TEXT;         -- 手順の版（渡した文の SHA-256 の頭）
ALTER TABLE review_thread_reviews ADD COLUMN concluded_by TEXT;             -- routine・claude。AI に聞いていなければ NULL
ALTER TABLE review_thread_reviews ADD COLUMN conclusion_model TEXT;         -- Routine では分からないので NULL
ALTER TABLE review_thread_reviews ADD COLUMN conclusion_asked_at INTEGER;
ALTER TABLE review_thread_reviews ADD COLUMN concluded_at INTEGER;
