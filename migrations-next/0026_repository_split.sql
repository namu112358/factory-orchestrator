-- 移る間の一意の索引を消し、2 つめのリポジトリの行を入れられるようにする（Issue #135。docs/repositories.md）。
--
-- 0025_repository.sql は、前の Worker が前の鍵の ON CONFLICT で書けるよう、作り直した表に前の鍵の一意の索引（*_single）を
-- 足した。この索引は、別のリポジトリの同じ番号（Issue・回・PR・配送の ID・知らせの ID・分）を断るので、2 つめのリポジトリの
-- Worker を配る前に消す。
--
-- このファイルは migrations/ に置かない（`wrangler d1 migrations apply` は、置いてあるものを全部まとめて当てるので、0025 と
-- 一緒に当たって、前の Worker の書き込みが落ちる間ができる）。当てるのは、次がそろった後:
--   1. どの Worker も新しい版（リポジトリの列を書く）になっている（前の版の Worker が残っていると、その書き込みが落ちる）。
--   2. queries/backfill-repository.sql を、配った後にもう 1 度流し、'' の行が無い（queries/repository-values.sql）。
-- 当てるときは、このファイルを migrations/0026_repository_split.sql へ移す PR を作り、マージした後に
-- `npx wrangler d1 migrations apply routines-metrics --remote` で当てる。何度流しても同じ（IF EXISTS）。
DROP INDEX IF EXISTS director_inbox_single;
DROP INDEX IF EXISTS runs_single;
DROP INDEX IF EXISTS pull_requests_single;
DROP INDEX IF EXISTS pr_revisions_single;
DROP INDEX IF EXISTS slack_notices_single;
DROP INDEX IF EXISTS rejected_requests_single;
