-- マージした PR の題（queries/pull-stages.sql）。前に記録した行は、毎時の仕事が GitHub から読み直して埋める。
-- 配る順: 先にこのマイグレーションを当て、その後で Worker を配る。
ALTER TABLE pull_facts ADD COLUMN title TEXT;
