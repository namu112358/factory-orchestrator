-- マージした PR の、だれが通したか・いつ始めたか・何回突き返されたか（docs/design/console.md の「ダッシュボード」）。
-- 毎時の仕事が GitHub から読んで足す。Webhook の記録が無い、始める前の PR も入る。
-- 配る順: どちらが先でもよい。表が無い間、本体の Worker は記録せず（ログに出すだけ）、管理画面は記録が無いと出す。
CREATE TABLE IF NOT EXISTS pull_facts (
  repository TEXT NOT NULL,
  pr INTEGER NOT NULL,
  merged_at INTEGER NOT NULL,
  by_person INTEGER NOT NULL CHECK (by_person IN (0, 1)), -- 1: 人がマージした・承認した
  first_commit_at INTEGER,          -- いちばん古い commit を書いた時刻（rebase しても変わらない。分からなければ NULL）
  review_failed INTEGER NOT NULL,   -- レビューのチェック（REVIEW_CHECK）が不合格にした commit の数
  sonar_failed INTEGER NOT NULL,    -- SonarQube Cloud が不合格にした commit の数
  returned INTEGER NOT NULL,        -- どちらかが不合格にした commit の数（両方でも 1）
  PRIMARY KEY (repository, pr)
);
