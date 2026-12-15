-- push の前のレビュー（Issue #68）の回数と結果を、/done の記録（routine_dones）に残す。
--
-- 実装と直しの Routine は、commit の後・push の前に、差分を別の文脈のサブエージェントに見せる（docs/jobs/prereview.md）。
-- その結果を、/done の本文の任意の項目 prereview で知らせる。形の合う値だけを残し、項目が無い・合わない値は NULL。
-- 別の表にせず列を足すのは、/done 1 回につき結果が 1 つで、回（issue・run）と終わり方と同じ行で読めるため。
-- 列を足すだけなので、今ある行には触らない（足した列は NULL）。指摘の本文は残さない。
ALTER TABLE routine_dones ADD COLUMN prereview_rounds INTEGER
  CHECK (prereview_rounds IS NULL OR prereview_rounds >= 0);          -- レビュー役に見せた回数（飛ばしたときは 0）
ALTER TABLE routine_dones ADD COLUMN prereview_rejections INTEGER
  CHECK (prereview_rejections IS NULL OR prereview_rejections >= 0);  -- 差し戻された回数
ALTER TABLE routine_dones ADD COLUMN prereview_result TEXT
  CHECK (prereview_result IN ('passed', 'skipped', 'gave-up'));       -- passed: 合格して push した・
                                                                       -- skipped: レビュー役を呼べず飛ばした・
                                                                       -- gave-up: 3 回続けて差し戻され、push せずに止めた
ALTER TABLE routine_dones ADD COLUMN prereview_blocking INTEGER
  CHECK (prereview_blocking IS NULL OR prereview_blocking >= 0);      -- 差し戻しで受けた止める指摘の件数の合計
