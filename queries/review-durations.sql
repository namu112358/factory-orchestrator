-- 見直しにかかった時間（1 時間ごと。Issue #196）
--
-- 何が分かるか:
--   リポジトリと 1 時間（UTC）ごとに、オーケストレーターの見直し（GitHub を読む → 決める）の件数と、
--   読むのにかかった時間・見直し全体の時間の中央値と最大。
--
-- 読み方（見直しのある時間帯だけ、新しい時間帯から 1 行ずつ。同じ時間帯はリポジトリの名前の順）:
--   repository    リポジトリ（'owner/name'）
--   hour          時間帯の始まり（UTC。'YYYY-MM-DD HH:00'）
--   reviews       見直しの数（読めなかった見直しも数える）
--   read_median   read_ms の中央値（ミリ秒。件数が偶数なら真ん中の 2 つの平均）
--   read_max      read_ms の最大（ミリ秒）
--   total_median  total_ms の中央値（ミリ秒。件数が偶数なら真ん中の 2 つの平均）
--   total_max     total_ms の最大（ミリ秒）
--
-- 前提:
--   1. 時間帯は at（見直しの記録を作った時刻。UNIX 時刻のミリ秒）を UTC の時間に丸めて決める。
--   2. engine = 'plan' の行だけを見る。migrations/0028_plan_review_durations.sql を当てる前の行（read_ms が NULL）は数えない。
--   3. total_ms は GitHub を読み始めてから見直しの記録を作るまでで、D1 への書き込み（送り待ちから後で書く）は入らない。
--      Workers では同期の計算の間は時計が進まないので、決める時間はほぼ 0 に見え、total_ms は主に読む時間と待ちになる。
--   4. D1（SQLite）には PERCENTILE が無いので、中央値は ROW_NUMBER() と COUNT() の窓関数で出す。
WITH
-- 1 つのリポジトリだけを見るときは、scope の '*' を 'owner/name' に替える（'*' は全部。Issue #135。docs/design/repositories.md）
scope(pattern) AS (VALUES ('*')),
reviews AS (
  SELECT
    repository,
    strftime('%Y-%m-%d %H:00', at / 1000, 'unixepoch') AS hour,
    read_ms,
    total_ms
  FROM plan_shadow
  WHERE engine = 'plan'
    AND read_ms IS NOT NULL
    AND total_ms IS NOT NULL
    AND repository GLOB (SELECT pattern FROM scope)
),
ranked AS (
  SELECT
    repository,
    hour,
    read_ms,
    total_ms,
    ROW_NUMBER() OVER (PARTITION BY repository, hour ORDER BY read_ms) AS read_rank,
    ROW_NUMBER() OVER (PARTITION BY repository, hour ORDER BY total_ms) AS total_rank,
    COUNT(*) OVER (PARTITION BY repository, hour) AS n
  FROM reviews
)
SELECT
  repository,
  hour,
  n AS reviews,
  AVG(CASE WHEN read_rank IN ((n + 1) / 2, (n + 2) / 2) THEN read_ms END) AS read_median,
  MAX(read_ms) AS read_max,
  AVG(CASE WHEN total_rank IN ((n + 1) / 2, (n + 2) / 2) THEN total_ms END) AS total_median,
  MAX(total_ms) AS total_max
FROM ranked
GROUP BY repository, hour
ORDER BY hour DESC, repository
