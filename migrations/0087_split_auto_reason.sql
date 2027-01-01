-- 承認を待たずに分ける案（approved_by が '(auto)'）の理由（docs/design/director.md の「大きい Issue の分割」）。
-- 'scope' は危険度と手間が自動の範囲、'wide' は設定「レビューする対象」の段で待たない。
-- NULL は、人が認めるのを待つ案か、この列より前の案（自動なら、どれも 'scope' と同じ）
-- 配る順: 先にこのマイグレーションを当て、その後で本体の Worker を配る（逆にすると、無い列を読み、分割が止まる）。
--   前の版の Worker は、この列を読まない。
ALTER TABLE issue_splits ADD COLUMN auto_reason TEXT;
