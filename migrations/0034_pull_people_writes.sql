-- 係の PR に担当者を付けた・レビューを頼んだ結果（Issue #810）。github_writes の kind は CHECK で label・ready に限られるので、
-- comment_writes と同じく別の表にした。login は回の持ち主（GitHub の login。秘密の値ではない）。本文・トークンは残さない。
-- 配る順: 先にこのマイグレーションを当て、その後で Worker を配る（表が無くても、担当者とレビューは頼むが、結果は残らない）。
CREATE TABLE pull_people_writes (
  repository TEXT NOT NULL DEFAULT '',
  id TEXT NOT NULL,
  issue INTEGER NOT NULL,
  pr INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('assignee', 'reviewer')),
  login TEXT,                        -- 頼んだ人（持ち主が分からないときは NULL）
  result TEXT NOT NULL CHECK (result IN ('written', 'unchanged', 'skipped', 'retry', 'gave-up')),
                                     -- unchanged: もう付いている・もう頼んである・skipped: 頼めないので頼まなかった
  reason TEXT,                       -- skipped の理由（author: 持ち主が PR の作者・no-owner: 持ち主が分からない）。
                                     -- gave-up で、GitHub が 2xx でも担当者に入れなかったときは not-assignable
  http_status INTEGER,
  attempts INTEGER NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (repository, id)
);

CREATE INDEX pull_people_writes_issue ON pull_people_writes (repository, issue, at);
