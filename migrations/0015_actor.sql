-- だれの操作かを、ログイン名だけで見分けない（Issue #70）。
--
-- 持ち主（人）・Routine のセッション・係の書き込みが同じ GitHub のアカウントで動くので、送り手（sender）では見分けない。
-- 係の書き込みのこだまは、指揮が「頼んだ書き込みと同じ中身か」で見分ける（src/core/echo.ts）。
-- 設定 GITHUB_WRITE_LOGIN は無くした。github_events.own（0011_fix_job.sql）は残すが、これからの行は NULL（見分けていない）。
-- 新しい列を足すだけなので、今ある行には触らない（足した列は NULL）。

-- 1. GitHub の出来事を、番の出来事にせずに捨てた理由。理由ごとに数える（queries/ignored-events.sql）。NULL: 捨てていない（か、番の出来事に関わらない）。
--    echo: 係の書き込みのこだまとして受け流した（指揮が決め、後から埋める）・
--    no-permission: 書き手に書き込みの権限が無いので数えなかった（変更を求めるレビュー）・
--    fork: fork から出た PR の出来事なので数えなかった・
--    wrong-app: 合否のチェックの名前でも、決めた App が付けたものでないので数えなかった
ALTER TABLE github_events ADD COLUMN ignored TEXT CHECK (ignored IN ('echo', 'no-permission', 'fork', 'wrong-app'));

-- 2. 受け箱に、Issue のラベルの出来事の中身（{"label": 名前, "action": "labeled" | "unlabeled"} の JSON）を残す。
--    指揮が、こだまかを見分けるのに使う。ラベルの出来事でない行・今ある行は NULL（こだまとして見分けない）。
ALTER TABLE director_inbox ADD COLUMN change TEXT;
