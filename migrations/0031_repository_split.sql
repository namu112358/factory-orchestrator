-- 移る間の一意の索引（*_single）を消し、2 つめのリポジトリの行を入れられるようにする（Issue #135・#367。docs/design/repositories.md）。
--
-- 0025_repository.sql は、前の Worker が前の鍵の ON CONFLICT で書けるよう、作り直した表に前の鍵の一意の索引を足した。
-- この索引は、別のリポジトリの同じ番号（Issue・回・PR・配送の ID・知らせの ID・分）を断るので、2 つめのリポジトリの Worker を
-- 配る前に当てる。
--
-- 番号: 0029_rest_notice.sql が slack_notices_single を作り直すので、まっさらな D1 でもそれより後に当たる番号にする。
--
-- 配る順: 今の Worker の書き込みは、どれもリポジトリを含む主キーの ON CONFLICT なので、この索引を使わない。
--   Worker を先に配っても、先に当てても動く。前の版（リポジトリの列を書かない）の Worker が残っている間は当てない。
--   当てる前に queries/repository-values.sql で、'' の行が無いことを確かめる（後だと、2 つめのリポジトリの行と見分けられない）。
DROP INDEX IF EXISTS director_inbox_single;
DROP INDEX IF EXISTS runs_single;
DROP INDEX IF EXISTS pull_requests_single;
DROP INDEX IF EXISTS pr_revisions_single;
DROP INDEX IF EXISTS slack_notices_single;
DROP INDEX IF EXISTS rejected_requests_single;
