-- 見直しの記録（plan_shadow の engine = 'plan' の行）に、見直しにかかった時間を足す（Issue #196。docs/director.md）。
-- どちらも NULL 可。今ある行は NULL のまま（埋めない）。前の版の Worker は新しい列に触らないので、当てた後も書ける。
--
-- 番号: 0026 は migrations-next/0026_repository_split.sql に取ってあり、0027 は 0027_fire_rate_limit.sql が使っているので、
--   0028 にする。
--
-- 配る順: 先に当て、その後で Worker を配る（逆にすると、配った Worker の plan_shadow への書き込みが、無い列で落ちる）。
ALTER TABLE plan_shadow ADD COLUMN read_ms INTEGER;  -- GitHub を読み始めてから読み終えるまで（ミリ秒。読めなかった見直しも測る）
ALTER TABLE plan_shadow ADD COLUMN total_ms INTEGER; -- GitHub を読み始めてから、見直しの記録を作るまで（ミリ秒。D1 への書き込みは入らない）
