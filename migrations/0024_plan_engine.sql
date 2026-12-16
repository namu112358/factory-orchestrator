-- 指揮の決め方を、今の姿を読んで決める形（plan）に切り替えられるようにする（Issue #136。docs/plan-engine.md）。
-- 新しい列と表なので、今ある行には触らない。前の Worker は、どちらも読み書きしない。

-- 見直しの記録は、影（PLAN_SHADOW）と同じ表に残す。engine: shadow（影の行。前からある行は NULL で、影の行）・
-- plan（DIRECTOR_ENGINE が plan のときの見直し。turn・work・run・passed は plan が導いた番、rule_phase・agree は NULL）
ALTER TABLE plan_shadow ADD COLUMN engine TEXT;

-- Issue のステータスを書いた結果（plan のときで、PLAN_WRITE_STATUS が 1 のときだけ）。github_writes の kind は CHECK で
-- label・ready に限られ、SQLite は CHECK を変えられないので、作り直さずに別の表にした。本文・秘密の値は残さない
CREATE TABLE status_writes (
  id TEXT PRIMARY KEY,
  issue INTEGER NOT NULL,
  name TEXT NOT NULL,                -- 書いたステータスの名前
  result TEXT NOT NULL CHECK (result IN ('written', 'unchanged', 'stale', 'retry', 'gave-up')),
  http_status INTEGER,               -- 最後に受けた GitHub の応答の状態（呼ぶ前に決まったとき・通信の失敗は NULL）
  attempts INTEGER NOT NULL,         -- キューから受け取った回数（1 から）
  at INTEGER NOT NULL                -- 結果が決まった時刻
);

CREATE INDEX status_writes_issue ON status_writes (issue, at);
