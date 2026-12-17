-- migrations/0025_repository.sql を当てる前に流す確かめ（Issue #135。docs/design/repositories.md）
--
-- 何が分かるか:
--   0025 は受け箱（director_inbox.delivery_id）と Slack の知らせ（slack_notices.id）を NOT NULL の主キーの表に作り直す。
--   SQLite の TEXT の主キーは NULL を許していたので、NULL の行があると、作り直しの写しで落ちる。
--   作り直す表に、前の鍵で重なる行があっても落ちる（前の主キーなので無いはずだが、確かめる）。
--
-- 読み方:
--   どの列も 0 なら当ててよい。0 でなければ当てずに、その行を調べる（消すか、値を入れるかは持ち主が決める）。
SELECT
  (SELECT COUNT(*) FROM director_inbox WHERE delivery_id IS NULL) AS inbox_null_ids,
  (SELECT COUNT(*) FROM slack_notices WHERE id IS NULL) AS slack_null_ids,
  (SELECT COUNT(*) FROM (SELECT delivery_id FROM director_inbox GROUP BY delivery_id HAVING COUNT(*) > 1))
    AS inbox_duplicates,
  (SELECT COUNT(*) FROM (SELECT id FROM slack_notices GROUP BY id HAVING COUNT(*) > 1)) AS slack_duplicates;
