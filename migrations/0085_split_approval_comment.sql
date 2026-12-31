-- 分割の案を管理画面で認めた記録のコメントの番号（docs/design/director.md の「大きい Issue の分割」）。
-- 流し直しても 2 つ書かないよう、案に 1 つ持つ。
-- 配る順: 先にこのマイグレーションを当て、その後で Worker を配る（逆にすると、案の読み出しが、無い列で落ちる）。
--   前の版の Worker は、この列を読まない。
ALTER TABLE issue_splits ADD COLUMN approval_comment_id INTEGER;
