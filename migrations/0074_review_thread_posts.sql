-- レビューのスレッドの判定を、GitHub に書いたかの記録（docs/design/worker.md の「判定をスレッドに書く」）。書く文は残さない。
-- 配る順: 先にこのマイグレーションを当て、その後で本体の Worker を配る。前に判定した行は NULL のままで、後から書かない。

-- post には、waiting（書くのを待っている）・replied（返信した。まだ閉じていない）・written（書き終えた）・
-- shadow（影なので書かなかった）・moved（書く前に、頭の commit かやり取りが替わったか、閉じられた）・failed（書けなかった）が入る。
-- failed のとき、failure は reply-failed か close-failed
ALTER TABLE review_thread_targets ADD COLUMN post TEXT;
ALTER TABLE review_thread_targets ADD COLUMN post_id TEXT;        -- 判定ごとの印。返信に隠して入れ、もう返信したかを見分ける
ALTER TABLE review_thread_targets ADD COLUMN posted TEXT;         -- 実際に返信した判定。3 回めの instruct は human になる
ALTER TABLE review_thread_targets ADD COLUMN post_until INTEGER;  -- 書いている受け手の印が切れる時刻
