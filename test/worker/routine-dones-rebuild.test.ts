/**
 * routine_dones の作り直し（migrations/0082_researched_outcome.sql）
 */
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";

const NAME = "0082_researched_outcome.sql";
const T = Date.UTC(2026, 11, 31, 1, 0, 0);

type Row = Record<string, string | number | null>;

const runAll = (queries: string[]) => env.DB.batch(queries.map((sql) => env.DB.prepare(sql)));

const rebuild = async () => {
  const queries = env.TEST_MIGRATIONS.find((m) => m.name === NAME)?.queries ?? [];
  expect(queries).not.toEqual([]);
  await runAll(queries);
};

/** routine_dones の形を変える文だけ（0019・0025 の、ほかの表とビューの文を除く） */
const SHAPES =
  /^(?:(?:CREATE|DROP|ALTER) TABLE(?: IF (?:NOT )?EXISTS)? routine_dones|INSERT INTO routine_dones|(?:CREATE|DROP) INDEX(?: IF (?:NOT )?EXISTS)? routine_dones)/u;

const withoutComments = (sql: string) =>
  sql
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("--"))
    .join("\n")
    .trim();

/** テストの前に全部当ててあるので、作り直しの前の形を、前のマイグレーションから作る */
const restoreBefore = async () => {
  const earlier = env.TEST_MIGRATIONS.filter((m) => m.name < NAME)
    .flatMap((m) => m.queries)
    .map(withoutComments)
    .filter((sql) => SHAPES.test(sql));
  await runAll(["DROP TABLE IF EXISTS routine_dones", ...earlier]);
};

const insert = (row: Row) =>
  env.DB.prepare(
    `INSERT INTO routine_dones (${Object.keys(row).join(", ")})
     VALUES (${Object.keys(row).map(() => "?")})`,
  )
    .bind(...Object.values(row))
    .run();

const base = { issue: 7, run: 1, outcome: "pr-created", result: "accepted", received_at: T };

const all = async (sql: string) => (await env.DB.prepare(sql).all<Row>()).results;
const rows = () => all("SELECT * FROM routine_dones ORDER BY rowid");
const columns = () => all("PRAGMA table_xinfo(routine_dones)");
const indexes = () =>
  all(
    `SELECT name, sql FROM sqlite_master
     WHERE type = 'index' AND tbl_name = 'routine_dones' ORDER BY name`,
  );

beforeEach(restoreBefore);

describe(`migrations/${NAME}（outcome に researched を足す作り直し）`, () => {
  it("今ある行を、すべての列の値と書いた順のまま残す", async () => {
    // 同じ時刻で、id の順と書いた順が逆。写す順が替わると落ちる
    await insert({
      ...base,
      id: "z",
      prereview_rounds: 3,
      prereview_rejections: 2,
      prereview_result: "passed",
      prereview_blocking: 5,
      repository: "owner/other",
    });
    await insert({ ...base, id: "m", outcome: "refined-interactive", result: "mismatch" });
    await insert({ ...base, id: "a", run: 2, outcome: "blocked", result: "stale" });
    const before = await rows();
    expect(before.map((r) => r.id)).toEqual(["z", "m", "a"]);

    await rebuild();
    expect(await rows()).toEqual(before);
  });

  it("列の型・既定値と索引を変えない", async () => {
    const before = { columns: await columns(), indexes: await indexes() };
    expect(before.columns.map((c) => c.name)).toContain("repository");

    await rebuild();
    expect({ columns: await columns(), indexes: await indexes() }).toEqual(before);
  });

  it("researched を受け、一覧に無い値は今までどおり断る", async () => {
    const researched = { ...base, id: "r", outcome: "researched" };
    await expect(insert(researched)).rejects.toThrow(/CHECK/u);

    await rebuild();
    await insert(researched);
    const known = ["pr-created", "refined", "refined-interactive", "fixed", "blocked", "failed"];
    for (const outcome of known) await insert({ ...base, id: outcome, outcome });
    expect((await rows()).map((r) => r.outcome)).toEqual(["researched", ...known]);

    const refused: Row[] = [
      { outcome: "unknown" },
      { result: "unknown" },
      { prereview_rounds: -1 },
      { prereview_rejections: -1 },
      { prereview_result: "unknown" },
      { prereview_blocking: -1 },
    ];
    for (const bad of refused)
      await expect(insert({ ...base, id: "bad", ...bad }), JSON.stringify(bad)).rejects.toThrow(
        /CHECK/u,
      );
  });

  it("途中の表が残っていても流し直せる", async () => {
    await insert({ ...base, id: "a" });
    const before = await rows();
    await env.DB.prepare("CREATE TABLE routine_dones_next (id TEXT)").run();

    await rebuild();
    expect(await rows()).toEqual(before);
  });
});
