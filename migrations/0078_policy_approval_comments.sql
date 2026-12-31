-- 承認した方針を、bot が Issue にコメントしたかの記録（docs/design/console.md の「方針の案」）。コメントは控えで、承認の元はこの表の text のまま。
-- 配る順: 先にこのマイグレーションを当て、その後で本体の Worker、管理画面の Worker の順に配る。前に承認した行は NULL のままで、自動では書かない（承認し直すと書く）。
ALTER TABLE policy_approvals ADD COLUMN comment_id INTEGER;     -- 書いたコメントの番号。まだ書けていなければ NULL
ALTER TABLE policy_approvals ADD COLUMN comment_until INTEGER;  -- 書いている受け手の印が切れる時刻
