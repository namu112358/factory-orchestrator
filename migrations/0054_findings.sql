-- 検査とレビューの指摘（docs/design/records.md の「指摘の記録」）。同じ種類の指摘が繰り返されていないかを数えるために残す。
-- 毎時の仕事が GitHub と SonarQube Cloud から読んで足す。指摘の文章は、コードや秘密の値が混ざりうるので残さず、url から読む。
-- 配る順: どちらが先でもよい。表が無い間、本体の Worker は記録せず、ログに出すだけ。
CREATE TABLE IF NOT EXISTS findings (
  repository TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('ci', 'comment', 'review', 'sonar')),
  id TEXT NOT NULL,                  -- 出どころの中で 1 つに決まる名前（チェックとレビューは「ID:何番め」）
  pr INTEGER,                        -- 分からなければ NULL（main のチェックなど）
  tool TEXT NOT NULL,                -- 検査・レビュー役の名前（fallow・oxlint・pullfrog など）
  kind TEXT,                         -- 規則の名前か、レビュー役が書いた種類。読めなければ NULL
  path TEXT,
  sha TEXT,                          -- 指摘が見た commit。分からなければ NULL（SonarQube Cloud）
  stops INTEGER NOT NULL CHECK (stops IN (0, 1)), -- 1: マージを止める指摘
  answer TEXT CHECK (answer IN ('answered', 'false-positive', 'fixed')), -- 返事・その後。無ければ NULL
  url TEXT NOT NULL,
  at INTEGER NOT NULL,               -- 指摘が付いた時刻
  PRIMARY KEY (repository, source, id)
);
-- もう読んだチェック・レビュー・PR（指摘が 0 件だったものを、毎時読み直さないため）
CREATE TABLE IF NOT EXISTS finding_reads (
  repository TEXT NOT NULL,
  source TEXT NOT NULL,
  subject INTEGER NOT NULL,
  PRIMARY KEY (repository, source, subject)
);
-- 繰り返された指摘（直近 30 日に 3 つ以上の PR で出た種類）。列の読み方は queries/repeated-findings.sql。
-- 読む側がどれも同じ数え方をするように、ビューに置く
CREATE VIEW IF NOT EXISTS repeated_findings AS
WITH
span(ms) AS (VALUES (30 * 86400000)),
clock(ms) AS (VALUES (CAST(strftime('%s', 'now') AS INTEGER) * 1000)),
counted AS (
  SELECT f.*, f.at > clock.ms - span.ms AS recent,
    ROW_NUMBER() OVER (
      PARTITION BY f.repository, f.tool, f.kind ORDER BY f.at DESC, f.id DESC
    ) AS n
  FROM findings AS f, span, clock
  WHERE f.kind IS NOT NULL AND f.pr IS NOT NULL AND f.at > clock.ms - 2 * span.ms
)
SELECT
  repository,
  tool,
  kind,
  COUNT(DISTINCT CASE WHEN recent THEN pr END) AS prs,
  COUNT(DISTINCT CASE WHEN NOT recent THEN pr END) AS prs_before,
  SUM(recent) AS findings,
  SUM(recent AND stops = 1) AS stops,
  SUM(recent AND COALESCE(answer, '') = 'false-positive') AS false_positives,
  MAX(CASE WHEN n = 1 THEN url END) AS example
FROM counted
GROUP BY repository, tool, kind
HAVING prs >= 3;
