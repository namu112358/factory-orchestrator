import {
  type DailyWrites,
  dailyWrites,
  parseD1WriteLimit,
  parseRowids,
  pickBaseline,
  type RowidSnapshot,
  utcDayStart,
} from "./core/d1-writes.ts";

/** 1 日の書き込みの上限の設定（任意。無ければ 10 万行。docs/d1-writes.md） */
export type D1UsageEnv = Env & { D1_DAILY_WRITE_LIMIT?: string };

/** 読める表の名前（SQLite の内部の表・D1 の内部の表（_cf_ で始まる）は除く） */
async function tableNames(db: D1Database): Promise<string[]> {
  const { results } = await db
    .prepare(
      `SELECT name FROM sqlite_master
       WHERE type = 'table' AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*'
       ORDER BY name`,
    )
    .all<{ name: string }>();
  return results.map((r) => r.name);
}

const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;

/**
 * 表ごとの rowid の最大（行の無い表は 0）。1 つの表で 1 行ずつ読むだけ（rowid の索引の端を読む）。
 * 表の名前は sqlite_master から読んだものだけを、引用符で囲んで使う。D1 は UNION の項の数を絞るので、表ごとの文を
 * 1 つの batch で流す。
 */
export async function readRowids(db: D1Database): Promise<RowidSnapshot> {
  const names = await tableNames(db);
  if (names.length === 0) return {};
  const results = await db.batch<{ rowid: number }>(
    names.map((n) => db.prepare(`SELECT COALESCE(MAX(rowid), 0) AS rowid FROM ${quoted(n)}`)),
  );
  return Object.fromEntries(names.map((n, i) => [n, results[i].results[0]?.rowid ?? 0]));
}

/** 表ごとの索引の数（主キー・一意の制約の索引（sqlite_autoindex_*）も数える） */
async function indexCounts(db: D1Database): Promise<Record<string, number>> {
  const { results } = await db
    .prepare(
      `SELECT tbl_name AS name, COUNT(*) AS n FROM sqlite_master
       WHERE type = 'index' GROUP BY tbl_name`,
    )
    .all<{ name: string; n: number }>();
  return Object.fromEntries(results.map((r) => [r.name, r.n]));
}

/**
 * 今日（UTC）の書き込みの見積もり（Issue #271）。目印は、毎時の突き合わせが reconcile_runs.d1_rowids に残した rowid
 * （どのリポジトリの Worker が残したものでもよい。D1 を共有するので、上限も共有する）。
 * 読むのは sqlite_master と、表ごとに 1 行と、目印の数行だけ（行の多い表を数え直さない）。
 */
export async function d1Usage(env: D1UsageEnv, now: number): Promise<DailyWrites> {
  const dayStart = utcDayStart(now);
  // 今日の 0 時以前の最後の目印と、今日の最初の目印（どちらかを使う。core/d1-writes.ts の pickBaseline）
  const { results } = await env.DB.prepare(
    `SELECT * FROM (
       SELECT window_at AS at, d1_rowids FROM reconcile_runs
       WHERE d1_rowids IS NOT NULL AND window_at <= ?1 ORDER BY window_at DESC LIMIT 1)
     UNION ALL
     SELECT * FROM (
       SELECT window_at AS at, d1_rowids FROM reconcile_runs
       WHERE d1_rowids IS NOT NULL AND window_at > ?1 ORDER BY window_at LIMIT 1)`,
  )
    .bind(dayStart)
    .all<{ at: number; d1_rowids: string }>();
  const snapshots = results.flatMap((r) => {
    const rowids = parseRowids(r.d1_rowids);
    return rowids === null ? [] : [{ at: r.at, rowids }];
  });
  const [rowids, indexes] = await Promise.all([readRowids(env.DB), indexCounts(env.DB)]);
  return dailyWrites(
    pickBaseline(snapshots, dayStart),
    rowids,
    indexes,
    parseD1WriteLimit(env.D1_DAILY_WRITE_LIMIT),
  );
}

/** d1Usage を呼び、読めなければ null（/state・毎時の突き合わせを、見積もりのために落とさない） */
export async function d1UsageSafely(env: D1UsageEnv, now: number): Promise<DailyWrites | null> {
  try {
    return await d1Usage(env, now);
  } catch (error) {
    console.error("D1 の書き込みを見積もれませんでした", error);
    return null;
  }
}
