-- 番の出来事にせずに捨てた GitHub の出来事の数（理由ごと。Issue #70）
--
-- 何が分かるか:
--   受け口・オーケストレーターが「だれの操作か」で捨てた出来事を、理由ごとに数える（github_events.ignored。migrations/0015_actor.sql）。
--   送り手（sender）では捨てない（持ち主・Routine のセッション・自動の書き込みが同じアカウントで動くため）。
--
-- 読み方（理由ごとに 1 行。捨てた出来事が無ければ 0 行）:
--   reason    理由。echo: 自動の書き込みのこだまとして受け流した（前の決まりのオーケストレーターが付けた。Issue #154 からは付かない）・
--             no-permission: 書き込みの権限の無い人の、変更を求めるレビューか答えのコメント・fork: fork から出た PR の出来事・
--             wrong-app: 合否のチェックの名前でも、決めた App が付けたものでない
--   events    出来事の数
--   unverified  そのうち、書き手の書き込みの権限を GitHub に聞けなかった（上限・誤り）ので数えなかった出来事の数
--               （no-permission だけ。github_events.permission_check。migrations/0020_reviewer_permission.sql。Issue #118）。
--               答えのコメントは、オーケストレーターが見直しで聞き直し、権限があれば後で答えとして数える（この行は書き直さない。Issue #782）
--   issues    出来事が指す Issue の数（Issue の出来事。番号の無い出来事は数えない）
--   prs       出来事が指す PR の数（PR・チェック・レビューの出来事。Issue と PR の番号は混ぜない）
--   first_at  最初に受けた時刻（UNIX 時刻のミリ秒）
--   last_at   最後に受けた時刻
--
-- 前提:
--   1. echo は、Issue #154 より前の行だけにある（今のオーケストレーターは、自動の書き込みの出来事も見直しの合図にするだけで、捨てない）。
--   2. 番の出来事に関わらない出来事（state:working を付けた・外したなど）は、オーケストレーターに渡らないので数えない。
--   3. 0015_actor.sql より前の行は NULL（数えない）。
--   4. no-permission は、author_association で数えなかった書き手のうち、GitHub に聞いても書き込みの権限が無かった・
--      聞けなかった人のもの（聞いて権限があった人のレビューは数えるので、ここには入らない。0020 より前の行は聞いていない）。
SELECT
  repository,
  ignored AS reason,
  COUNT(*) AS events,
  SUM(CASE WHEN permission_check = 'unverified' THEN 1 ELSE 0 END) AS unverified,
  COUNT(DISTINCT issue) AS issues,
  COUNT(DISTINCT pr) AS prs,
  MIN(received_at) AS first_at,
  MAX(received_at) AS last_at
FROM github_events
WHERE ignored IS NOT NULL
GROUP BY repository, ignored
ORDER BY repository, ignored
