-- 今の姿を読んで決める形の影の記録（Issue #133。docs/plan-shadow.md）。
-- 設定 PLAN_SHADOW が 1 のときだけ、指揮が出来事を受けたときと毎時の突き合わせのときに、その Issue を本物の GitHub から読み、
-- plan（src/core/plan.ts）の答えを 1 行残す。今の決まりの答え（番・状態）を同じ行に並べ、食い違いを問い合わせで数える
-- （queries/plan-shadow.sql）。書き込み・起動・ラベル・Slack は一切しない。
-- 新しい表なので、今ある行には触らない。前の Worker は、この表を読み書きしない。
CREATE TABLE plan_shadow (
  id TEXT PRIMARY KEY,               -- 見直しごとの ID（指揮が付ける）
  issue INTEGER NOT NULL,
  at INTEGER NOT NULL,               -- 見直した時刻（指揮の時計。UNIX 時刻のミリ秒）
  cause TEXT NOT NULL,               -- 見直しの合図（出来事の種類・reconcile）
  outcome TEXT NOT NULL,             -- 読めたか（ok・not-found・failed・rate-limited）
  detail TEXT,                       -- 読めなかった理由
  api_calls INTEGER NOT NULL,        -- この見直しで GitHub を読んだ回数
  phase TEXT,                        -- plan の状態の名前（refine-wait・implementing・human-wait など）
  wait TEXT,                         -- plan の人待ちの理由（人待ちでなければ NULL）
  job TEXT,                          -- plan の待ちで、関門を通ったら起動する仕事
  actions TEXT,                      -- plan のすること（JSON の配列。書かない）
  next_at INTEGER,                   -- plan の次に見直す時刻
  turn TEXT,                         -- 今の決まりの番（指揮の台帳。知らない Issue は NULL）
  work TEXT,                         -- 今の決まりの次の仕事
  run INTEGER,                       -- 今の決まりの回の番号
  passed INTEGER,                    -- 今の決まりの Approve 待ちの印
  rule_phase TEXT,                   -- 今の決まりの状態を、状態の名前に直したもの（src/core/plan-shadow.ts の phaseOfState）
  agree INTEGER,                     -- phase と rule_phase が同じか（1・0。読めなかった行は NULL）
  status_name TEXT,                  -- 今の Issue のステータスの名前（無ければ NULL）
  status_category TEXT,              -- 今の Issue のステータスの分類
  want_category TEXT,                -- statusOf の分類（書かない状態なら NULL）
  status_differs INTEGER             -- ステータスを書くことに出したか（1・0）
);

CREATE INDEX plan_shadow_issue_at ON plan_shadow (issue, at);
CREATE INDEX plan_shadow_at ON plan_shadow (at);
