-- 管理画面の控えが、だれのものか（docs/design/console.md の「見られるリポジトリ」）。個人のアカウントに、本人でない人も入れるようにするため。
-- 配る順: 先にこのマイグレーションを当て、その後で本体の Worker、管理画面の Worker の順に配る。逆の順では、前の版の本体の Worker が、
-- 個人のアカウントに足したリポジトリを、コラボレーターの控えにも書いてしまう（招待していないリポジトリの名前が見える）。
-- 列が無い間、新しい管理画面はログインを断る
ALTER TABLE console_views ADD COLUMN relation TEXT NOT NULL DEFAULT 'unknown';
  -- src/console/view.ts の Relation。前の版が書いた行は unknown（本人として扱わない。ログインし直すと入る）
