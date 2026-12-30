/**
 * 管理画面の「動きの記録」の API（src/console/timeline-api.ts）。リポジトリとログイン名はすべて作り物
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, expect, it } from "vitest";

import { END_DEF, FLOW } from "../../src/flow/core/flow.ts";
import {
  call,
  cleanConsole,
  NOW,
  prepareConsole,
  REPOSITORY,
  seed,
  signIn,
} from "./support/console.ts";

const TIMELINE = "/api/accounts/acme/timeline";
const SECRET = "Acme/secret";
const PAGE = 30;
const TABLES = ["runs", "pull_facts", "repository_mode_changes", "issue_snapshots"];

beforeAll(prepareConsole);
beforeEach(seed);
afterEach(async () => {
  await cleanConsole();
  await env.DB.batch([
    ...TABLES.map((table) => env.DB.prepare(`DELETE FROM ${table}`)),
    env.DB.prepare("DELETE FROM repositories WHERE repository = ?").bind(SECRET),
  ]);
});

type Run = {
  issue: number;
  run?: number;
  repository?: string;
  requested?: number | null;
  fired?: number | null;
  claimed?: number | null;
  ended?: number | null;
  kind?: string | null;
  outcome?: string | null;
  failures?: number | null;
};
const run = (given: Run) => {
  const row = { run: 1, repository: REPOSITORY, requested: NOW, fired: null, ...given };
  return env.DB.prepare(
    `INSERT INTO runs (repository, issue, run, job, requested_at, fired_at, claimed_at, ended_at,
       end_kind, outcome, fire_failures) VALUES (?, ?, ?, 'implement', ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    row.repository,
    row.issue,
    row.run,
    row.requested,
    row.fired,
    row.claimed ?? null,
    row.ended ?? null,
    row.kind ?? null,
    row.outcome ?? null,
    row.failures ?? null,
  );
};
type Fact = { pr: number; at: number; byPerson?: number; title?: string; repository?: string };
const fact = ({ pr, at, byPerson = 0, title, repository = REPOSITORY }: Fact) =>
  env.DB.prepare(
    `INSERT INTO pull_facts (repository, pr, merged_at, by_person, review_failed, sonar_failed,
       returned, title) VALUES (?, ?, ?, ?, 0, 0, 0, ?)`,
  ).bind(repository, pr, at, byPerson, title ?? null);
const change = (at: number, repository = REPOSITORY) =>
  env.DB.prepare(
    `INSERT INTO repository_mode_changes (repository, from_mode, to_mode, changed_by, changed_at)
     VALUES (?, 'shadow', 'live', 'boss', ?)`,
  ).bind(repository, at);

type Item = { id: string; kind: string; at: number; repository: string } & Record<string, unknown>;
type Body = { items: Item[]; next: string | null };

const ask = async (query: Record<string, string> = {}, code = "code-a") =>
  call([TIMELINE, new URLSearchParams(query).toString()].join("?"), await signIn(code));
const read = async (query: Record<string, string> = {}, code = "code-a"): Promise<Body> => {
  const response = await ask(query, code);
  expect(response.status).toBe(200);
  return (await response.json()) as Body;
};
/** 続きが無くなるまで読んだ、全部の区切り */
const readAll = async (query: Record<string, string> = {}): Promise<Item[][]> => {
  const pages: Item[][] = [];
  let next: string | null = null;
  do {
    const body: Body = await read({ ...query, ...(next !== null && { before: next }) });
    pages.push(body.items);
    ({ next } = body);
  } while (next !== null);
  return pages;
};
const idsOf = (items: readonly Item[]): string[] => items.map((item) => item.id);

it("3 種類を時刻の新しい順に混ぜ、画面に要るものを返す", async () => {
  await env.DB.batch([
    change(NOW - 1),
    fact({ pr: 7, at: NOW - 2, title: "題の付いた PR" }),
    run({ issue: 3, fired: NOW - 3 }),
    fact({ pr: 8, at: NOW - 4, byPerson: 1 }),
    env.DB.prepare(
      "INSERT INTO issue_snapshots (repository, snapshot, read_at) VALUES (?, ?, 1)",
    ).bind(
      REPOSITORY.toLowerCase(),
      JSON.stringify({ issues: [{ issue: 3, title: "控えにある Issue" }] }),
    ),
    run({ issue: 4, fired: NOW - 5 }),
  ]);
  const { items, next } = await read({ repository: "acme/APP" });
  expect(next).toBeNull();
  expect(items).toMatchObject(
    [
      { kind: "mode", at: NOW - 1, from_mode: "shadow", to_mode: "live", changed_by: "boss" },
      { kind: "merge", at: NOW - 2, pr: 7, title: "題の付いた PR", by_person: false },
      {
        kind: "run",
        at: NOW - 3,
        issue: 3,
        title: "控えにある Issue",
        job: "implement",
        end: null,
      },
      { kind: "merge", at: NOW - 4, pr: 8, title: null, by_person: true },
      { kind: "run", at: NOW - 5, issue: 4, title: null, job: "implement", end: null },
    ].map((item) => ({ repository: REPOSITORY, ...item })),
  );
});

it("同じ時刻の記録が区切りをまたいでも、抜けも重なりもしない", async () => {
  await env.DB.batch([
    ...Array.from({ length: 25 }, (_, i) => [
      run({ issue: i + 1, fired: NOW }),
      run({ issue: i + 1, run: 2, fired: NOW, repository: REPOSITORY.toLowerCase() }),
      fact({ pr: i + 1, at: NOW }),
      change(NOW),
    ]).flat(),
    change(NOW + 1),
    fact({ pr: 99, at: NOW - 1 }),
  ]);
  const pages = await readAll();
  expect(pages.map((page) => page.length)).toEqual([PAGE, PAGE, PAGE, 12]);
  const items = pages.flat();
  expect(new Set(idsOf(items)).size).toBe(102);
  expect(items[0]?.at).toBe(NOW + 1);
  expect(items.at(-1)).toMatchObject({ kind: "merge", pr: 99 });
});

it("ちょうど 1 区切りの件数なら、続きは無い", async () => {
  await env.DB.batch(Array.from({ length: PAGE }, (_, i) => change(NOW - i)));
  const { items, next } = await read();
  expect([items.length, next]).toEqual([PAGE, null]);
});

it("種類で絞り、続きも同じ種類だけを読む", async () => {
  await env.DB.batch(
    Array.from({ length: PAGE + 1 }, (_, i) => [
      run({ issue: i + 1, fired: NOW }),
      fact({ pr: i + 1, at: NOW }),
      change(NOW),
    ]).flat(),
  );
  for (const kind of ["run", "merge", "mode"]) {
    const pages = await readAll({ kind });
    expect(pages.map((page) => page.length)).toEqual([PAGE, 1]);
    expect(new Set(pages.flat().map((item) => item.kind))).toEqual(new Set([kind]));
    expect(new Set(idsOf(pages.flat())).size).toBe(PAGE + 1);
  }
});

it("見られないリポジトリの記録は、応答に出ない。名指しは、台帳に無いリポジトリと同じ答えにする", async () => {
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO repositories (repository, mode, settings, updated_at) VALUES (?, 'live', '{}', 0)",
    ).bind(SECRET),
    ...[SECRET, "other/tool", REPOSITORY].flatMap((repository) => [
      run({ issue: 1, fired: NOW, repository }),
      fact({ pr: 1, at: NOW, repository }),
      change(NOW, repository),
    ]),
  ]);
  const repositories = async (code: string) =>
    new Set((await read({}, code)).items.map((item) => item.repository));
  expect(await repositories("code-a")).toEqual(new Set([SECRET, REPOSITORY]));
  for (const code of ["code-external", "code-admin-external"]) {
    expect(await repositories(code), code).toEqual(new Set([REPOSITORY]));
  }
  const named = async (repository: string) => {
    const response = await ask({ repository }, "code-external");
    return [response.status, await response.text()];
  };
  expect(await named(SECRET)).toEqual(await named("Acme/missing"));
  expect((await named(SECRET))[0]).toBe(400);
  expect((await read({ repository: SECRET })).items).toHaveLength(3);
});

it("前の「切り替えの記録」に出ていたもの（台帳に無いリポジトリの分も、20 件より前も）が、全部出る", async () => {
  await env.DB.batch([
    ...Array.from({ length: 40 }, (_, i) => change(NOW - i)),
    change(NOW - 100, SECRET),
  ]);
  const items = (await readAll({ kind: "mode" })).flat();
  const { results } = await env.DB.prepare(
    `SELECT repository, from_mode, to_mode, changed_by, changed_at AS at
     FROM repository_mode_changes ORDER BY changed_at DESC, id DESC`,
  ).all();
  expect(items).toMatchObject(results);
  expect(items).toHaveLength(41);
});

it("起動していない回（影の間・頼んだだけ）は出さず、試してあきらめた回は出す", async () => {
  await env.DB.batch([
    run({ issue: 1 }),
    run({ issue: 2, ended: NOW, kind: "fire-failed" }),
    run({ issue: 3, ended: NOW, kind: "expired" }),
    run({ issue: 4, ended: NOW, kind: "fire-failed", failures: 3 }),
    run({ issue: 5, claimed: NOW - 1 }),
  ]);
  const { items } = await read();
  expect(items.map(({ issue, at }) => [issue, at])).toEqual([
    [4, NOW],
    [5, NOW - 1],
  ]);
});

it("終わり方の言葉は、flow.json の定義から引く", async () => {
  await env.DB.batch([
    run({ issue: 5, fired: NOW, ended: NOW, kind: "done", outcome: "pr-created" }),
    run({ issue: 4, fired: NOW, ended: NOW, kind: "expired" }),
    run({ issue: 3, fired: NOW, ended: NOW, kind: "superseded" }),
    run({ issue: 2, fired: NOW, ended: NOW, kind: "done", outcome: "new-outcome" }),
    run({ issue: 1, fired: NOW }),
  ]);
  const { items } = await read();
  expect(items.map((item) => item["end"])).toEqual([
    END_DEF["pr-created"].meaning,
    END_DEF.expired.meaning,
    FLOW.recordEnds[0]?.meaning,
    "new-outcome",
    null,
  ]);
});

it("読めない種類・位置と、書き込みは断る", async () => {
  for (const query of [{ kind: "other" }, { kind: "toString" }, { before: "1.1.1.1" }]) {
    expect((await ask(query)).status, JSON.stringify(query)).toBe(400);
  }
  const who = await signIn("code-a");
  expect((await call(TIMELINE, { ...who, method: "PUT", body: {} })).status).toBe(405);
});
