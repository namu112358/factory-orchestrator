-- 人ごとの Routine を起動し、並行の上限を人ごとに数える（Issue #125。親の Issue #120 の A2・A3。docs/design/routines.md）。
--
-- 回の持ち主（だれの Routine に頼むか）を、記録に残す列を足す。新しい列を足すだけなので、今ある行には触らない（足した列は NULL）。
--
-- 配る順: このマイグレーションを先に当て、その後で Worker を配る。
--   前の Worker は、足した列を書かないので、当てた後の D1 でもそのまま動く。新しい Worker を当てる前の D1 に配ると、受け箱
--   （director_inbox）に people の列で読み書きできず、当てるまでの間、受け箱に入れる GitHub の Webhook すべて・/signal・
--   OTLP の記録（生存の知らせ）・毎時の突き合わせと渡し直しが落ちる（作業中の回が期限切れになりうる）。配る順を守る。

-- 1. 受け箱: Issue の出来事の人（送り手・担当者の 1 人め・Issue を作った人・着手の札を付けた出来事か）の JSON
--    （src/core/person.ts の People。bot は入れない）。指揮が回の持ち主を決める
ALTER TABLE director_inbox ADD COLUMN people TEXT;

-- 2. することの記録: 起動の依頼の回の持ち主（ログイン名。分からない・起動でなければ NULL）
ALTER TABLE director_actions ADD COLUMN owner TEXT;

-- 3. 回: 回の持ち主（いちばん先に持ち主の分かった起動の依頼のもの。queries/rebuild-run-owners.sql で作り直せる）。人ごとの集計に使う
ALTER TABLE runs ADD COLUMN owner TEXT;

-- 4. 起動の試み: 呼んだ起動の口（'default': 既定の口・'login:<小文字のログイン名>': その人の口。口が決まらなかったときは NULL）と、
--    呼ばずに決めた結果の理由（'no-routine': 回の持ち主の口も既定の口も無いので、起動せずに人の番にした。result は fatal）
ALTER TABLE routine_fire_attempts ADD COLUMN port TEXT;
ALTER TABLE routine_fire_attempts ADD COLUMN detail TEXT;
