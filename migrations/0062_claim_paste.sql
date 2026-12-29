-- Routine に貼った指示文の版（docs/routine/prompt.md）。/claim の本文の任意の paste を残し、管理画面で、貼り直しの要る口を見分ける。
-- 前の指示文は送らないので NULL（この列を足す前の行も NULL）。
-- 配る順: マイグレーション → 本体の Worker と管理画面。逆にすると、/claim の記録を D1 に書けずに溜まり、起動用 API の一覧も読めない。
ALTER TABLE routine_claims ADD COLUMN paste INTEGER;
