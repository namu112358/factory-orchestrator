-- 係が見るリポジトリの台帳（Issue #800。docs/design/repositories.md の「リポジトリの台帳」）。
-- 1 行が 1 つのリポジトリ（owner/name）。mode は live・shadow・paused のどれか（ほかの値は shadow と読む）。
-- settings は、リポジトリごとに変えられる設定（src/repository/core/env-names.ts の perRepository の名前）の JSON。
-- 秘密の値は入れない。行が無いリポジトリは、Worker の環境変数（GITHUB_REPOSITORY と、ほかの設定）で動く。
--
-- 配る順: どちらが先でもよい。表が無い間、Worker は台帳を空として読む（GET /state の repositories の unavailable に出る）。
CREATE TABLE IF NOT EXISTS repositories (
  repository TEXT PRIMARY KEY NOT NULL CHECK (repository = trim(repository) AND repository LIKE '_%/_%'),
  mode TEXT NOT NULL DEFAULT 'shadow',
  settings TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL
);
