-- 別の置き場のマイグレーション（--schema-dir で前を読む）
DELETE FROM tmp;
UPDATE logs SET at = 0;
PRAGMA optimize;
