/**
 * 管理画面のカンバンの API（src/console/board-api.ts）。リポジトリ・ログイン名・題はすべて作り物
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, expect, it } from "vitest";

import { planReviewStatement } from "../../src/director/records.ts";
import { jstDay, jstDayStart } from "../../src/flow/core/jst-day.ts";
import {
  call,
  cleanWithHidden,
  consoleEnv,
  HIDDEN,
  NOW,
  prepareConsole,
  REPOSITORY,
  seedWithHidden,
  signIn,
} from "./support/console.ts";

const BOARD = "/api/accounts/acme/board";
const READ_AT = NOW - 1000;
const TODAY = jstDayStart(jstDay(NOW));

beforeAll(prepareConsole);
beforeEach(async () => {
  await seedWithHidden();
  await mode("live");
});
afterEach(async () => {
  await cleanWithHidden();
  for (const table of ["issue_snapshots", "plan_shadow", "runs", "pull_facts", "pull_issues"]) {
    await env.DB.exec(`DELETE FROM ${table}`);
  }
});

const mode = (value: string) =>
  env.DB.prepare("UPDATE repositories SET mode = ?").bind(value).run();

const listed = (issue: number, over: Record<string, unknown> = {}) => ({
  issue,
  title: `題 ${issue}`,
  people: ["dev-a"],
  labels: [],
  phase: "implementing",
  wait: null,
  since: 1,
  blockedBy: 0,
  overlapWith: [],
  linkedHold: null,
  autoSkip: null,
  ...over,
});
const put = (issues: unknown[], repository = REPOSITORY, readAt = READ_AT) =>
  env.DB.prepare("INSERT INTO issue_snapshots VALUES (?, ?, ?)")
    .bind(repository, JSON.stringify({ autoRefine: true, issues }), readAt)
    .run();
const review = (issue: number, phase: string, over: object = {}, repository = REPOSITORY) =>
  planReviewStatement(env.DB, repository, {
    kind: "plan-review",
    id: crypto.randomUUID(),
    issue,
    at: NOW - 500,
    cause: "touch",
    outcome: "ok",
    detail: null,
    calls: 1,
    phase,
    wait: null,
    job: null,
    actions: null,
    nextAt: null,
    run: null,
    statusName: null,
    statusCategory: null,
    readMs: 1,
    totalMs: 1,
    ...over,
  } as Parameters<typeof planReviewStatement>[2]).run();
const pull = (pr: number, issue: number | null, repository = REPOSITORY) =>
  env.DB.prepare("INSERT INTO pull_requests (repository, pr, issue) VALUES (?, ?, ?)").bind(
    repository,
    pr,
    issue,
  );
const merge = (pr: number, at = NOW - 10) =>
  env.DB.prepare("UPDATE pull_requests SET merged_at = ?, closed_at = ? WHERE pr = ?")
    .bind(at, at, pr)
    .run();
const link = (pr: number, issue: number) =>
  env.DB.prepare("INSERT INTO pull_issues (repository, pr, issue) VALUES (?, ?, ?)")
    .bind(REPOSITORY, pr, issue)
    .run();
const fact = (pr: number, title: string) =>
  env.DB.prepare(
    `INSERT INTO pull_facts (repository, pr, merged_at, by_person, review_failed, sonar_failed, returned, title)
     VALUES (?, ?, 1, 0, 0, 0, 0, ?)`,
  )
    .bind(REPOSITORY, pr, title)
    .run();

type Card = { issue: number | null; pr: number | null; column: string; role: string | null } & {
  title: string | null;
};
type Shown = { repository: string; read_at: number | null; manual: number | null; cards: Card[] };
const UNREAD = { read_at: null, manual: null, cards: [], epics: null, blocks: null, unknown: null };
type Who = Awaited<ReturnType<typeof signIn>>;
const ask = (who: Who, query: Record<string, string> = {}) =>
  call([BOARD, new URLSearchParams(query)].join("?"), who);
const read = async (query: Record<string, string> = {}, code = "code-a") => {
  const response = await ask(await signIn(code), query);
  expect(response.status).toBe(200);
  return (await response.json()) as { now: number; repositories: Shown[] };
};
const shownOf = async (name = REPOSITORY): Promise<Shown> => {
  const { repositories } = await read({ repository: name.toLowerCase() });
  expect(repositories).toHaveLength(1);
  return repositories[0] as Shown;
};
const places = async () =>
  (await shownOf()).cards.map(({ issue, pr, column, role }) => [issue, pr, column, role]);

it("画面に要るものを、リポジトリごとに返す", async () => {
  await put([
    listed(1, { phase: "human-wait", wait: "answer", since: 5 }),
    listed(2, {
      labels: ["type:epic"],
      phase: null,
      children: { total: 3, completed: 1 },
      blockers: { count: 0, issues: [] },
    }),
    listed(3, { phase: "human-driven", parent: 2, blockers: { count: 2, issues: [1] } }),
  ]);
  await pull(7, 1).run();
  const { now, repositories } = await read();
  expect(now).toBe(NOW);
  expect(repositories.map((r) => r.repository)).toEqual([REPOSITORY, HIDDEN]);
  expect(repositories[0]).toEqual({
    repository: REPOSITORY,
    mode: "live",
    read_at: READ_AT,
    manual: 2,
    epics: [
      {
        issue: 2,
        title: "題 2",
        total: 3,
        completed: 1,
        later: 1,
        stage: "stuck",
        waits: [{ on: "start", numbers: [3] }],
      },
    ],
    blocks: [
      {
        issue: 1,
        title: "題 1",
        waiting: [3],
        place: "person",
        state: expect.any(String),
        todo: expect.any(String),
      },
    ],
    // 1 は前の版の控えの形（欄が無い）、3 は別のリポジトリの前提がある
    unknown: [1, 3],
    cards: [
      {
        issue: 1,
        pr: 7,
        title: "題 1",
        column: "you",
        role: "guide",
        state: expect.any(String),
        since: 5,
        reason: expect.any(String),
        todo: expect.any(String),
        parent: null,
      },
    ],
  });
  expect(repositories[1]).toMatchObject(UNREAD);
});

it("見直しの記録が入ると、次の読みで列が変わり、閉じた Issue は消える", async () => {
  await put([listed(1)]);
  await pull(7, 1).run();
  expect(await places()).toEqual([[1, 7, "build", "build"]]);
  await review(1, "review-wait");
  expect(await places()).toEqual([[1, 7, "review", "review"]]);
  await review(1, "done", { at: NOW - 50 });
  expect(await places()).toEqual([]);
});

it("PR のマージが入ると、止めたリポジトリで見直しが無くても、次の読みで今日マージに移る", async () => {
  await mode("paused");
  await put([listed(1, { phase: "review-wait", parent: 2 })]);
  await pull(7, 1).run();
  expect(await places()).toEqual([[1, 7, "review", null]]);
  await merge(7);
  expect((await shownOf()).cards).toEqual([
    {
      issue: 1,
      pr: 7,
      title: "題 1",
      column: "merged",
      role: null,
      state: "マージ済み",
      since: NOW - 10,
      reason: null,
      todo: null,
      parent: 2,
    },
  ]);
});

it("日付の変わる前にマージした PR の Issue は、待っていた列にも今日マージにも出さない", async () => {
  await mode("paused");
  await put([listed(1, { phase: "review-wait" })], REPOSITORY, TODAY - 100);
  await pull(7, 1).run();
  await merge(7, TODAY - 1);
  expect(await places()).toEqual([]);
  await merge(7, TODAY);
  expect(await places()).toEqual([[1, 7, "merged", null]]);
});

it("ブランチから引けない PR は、本文で結んだ Issue に寄せ、題は PR のものを使う。控えが無くても出す", async () => {
  for (const pr of [7, 8]) {
    await pull(pr, null).run();
    await merge(pr);
  }
  await link(7, 1);
  await fact(7, "PR の題");
  const cards = async () =>
    (await shownOf()).cards
      .map(({ issue, pr, title }) => [issue, pr, title])
      .toSorted((a, b) => Number(a[1]) - Number(b[1]));
  const expected = [
    [1, 7, "PR の題"],
    [null, 8, null],
  ];
  expect(await cards()).toEqual(expected);
  expect(await shownOf()).toMatchObject({ read_at: null, manual: null });
  await put([]);
  expect(await cards()).toEqual(expected);
});

it("今日マージは、番号の大きいほうから 300 件の PR だけを見る", async () => {
  await env.DB.batch(Array.from({ length: 301 }, (_, i) => pull(100 + i, null)));
  await merge(100);
  await merge(101);
  expect(await places()).toEqual([[null, 101, "merged", null]]);
});

it("台帳と記録で大文字と小文字が違っても、控え・見直し・PR を見つける", async () => {
  const recorded = REPOSITORY.toUpperCase();
  await put([listed(1), listed(2)], recorded);
  await pull(9, 3, recorded).run();
  await merge(9);
  await review(1, "review-wait", {}, recorded);
  await pull(7, 1, recorded).run();
  await pull(8, 2, REPOSITORY.toLowerCase()).run();
  expect(await places()).toEqual([
    [1, 7, "review", "review"],
    [2, 8, "build", "build"],
    [3, 9, "merged", null],
  ]);
});

it("paused と shadow では、動いている役を返さない", async () => {
  await put([
    listed(1),
    listed(2, { phase: "refining" }),
    listed(3, { phase: "human-driven", labels: ["state:working"] }),
    listed(4, { phase: "human-wait", wait: "answer" }),
  ]);
  expect((await places()).some(([, , , role]) => role !== null)).toBe(true);
  for (const value of ["paused", "shadow"]) {
    await mode(value);
    const { cards } = await shownOf();
    expect(cards.length, value).toBeGreaterThan(0);
    expect(
      cards.filter(({ role }) => role !== null),
      value,
    ).toEqual([]);
  }
});

it("見られないリポジトリは、名前も題も件数も出さず、名指ししても台帳に無いものと同じ答えで断る", async () => {
  const children = { total: 4321, completed: 0 };
  const blockers = { count: 1, issues: [8765] };
  await put([listed(1, { title: "秘密の題", children, blockers })], HIDDEN);
  await pull(7, 1, HIDDEN).run();
  await merge(7);
  const seen = (await read()).repositories.find((r) => r.repository === HIDDEN);
  expect(seen).toMatchObject({
    epics: [{ issue: 1, title: "秘密の題", total: 4321 }],
    blocks: [{ issue: 8765, waiting: [1] }],
  });
  for (const code of ["code-external", "code-admin-external"]) {
    const { repositories } = await read({}, code);
    expect(repositories, code).toEqual([{ repository: REPOSITORY, mode: "live", ...UNREAD }]);
    const who = await signIn(code);
    const named = async (name: string) => {
      const response = await ask(who, { repository: name });
      return { status: response.status, body: await response.json() };
    };
    const refused = await named("acme/secret");
    expect(refused.status, code).toBe(400);
    expect(refused, code).toEqual(await named("acme/unknown"));
  }
  expect((await call(BOARD, await signIn("code-outsider"))).status).toBe(403);
});

it("読めない控えは、読んだ時刻を空で返す", async () => {
  await env.DB.prepare("INSERT INTO issue_snapshots VALUES (?, '{}', ?)")
    .bind(REPOSITORY, READ_AT)
    .run();
  expect(await shownOf()).toMatchObject(UNREAD);
});

it("書き込みは受けない", async () => {
  const who = await signIn("code-a");
  expect((await call(BOARD, { ...who, method: "PUT", body: {} })).status).toBe(405);
});

/** API の 1 回の読みで、D1 が読んだ行の合計 */
async function rowsRead(): Promise<number> {
  let total = 0;
  const count = <T extends { meta: { rows_read?: number } }>(result: T): T => {
    total += result.meta.rows_read ?? 0;
    return result;
  };
  const wrap = (statement: D1PreparedStatement): D1PreparedStatement =>
    ({
      bind: (...values: unknown[]) => wrap(statement.bind(...values)),
      all: async () => count(await statement.all()),
      first: async () => count(await statement.all()).results[0] ?? null,
    }) as unknown as D1PreparedStatement;
  const DB = { prepare: (sql: string) => wrap(env.DB.prepare(sql)) } as unknown as D1Database;
  const who = await signIn("code-a");
  const response = await call(BOARD, { ...who, env: consoleEnv({ DB }) });
  expect(response.status).toBe(200);
  return total;
}

it("過ぎた PR・見直し・回がいくら増えても、読む行は増えない", async () => {
  const numbers = Array.from({ length: 90 }, (_, i) => 5000 + i);
  await put(numbers.map((issue) => listed(issue)));
  await env.DB.batch(numbers.map((issue) => pull(issue + 1000, issue)));
  // 今日マージで見る件数は、先に埋めておく
  await env.DB.batch(Array.from({ length: 210 }, (_, i) => pull(3000 + i, 1000 + i)));
  for (let pr = 3000; pr < 3140; pr++) {
    await merge(pr);
    await fact(pr, "PR の題");
  }
  for (const issue of numbers) await review(issue, "review-wait");
  const before = await rowsRead();
  expect(before).toBeLessThan(1600);
  await env.DB.batch(Array.from({ length: 600 }, (_, i) => pull(2 + i, 1 + i)));
  for (const issue of numbers) await review(issue, "implementing", { at: READ_AT - 1 });
  await env.DB.prepare(
    `INSERT INTO runs (repository, issue, run, requested_at, fired_at)
     SELECT ?, value, 1, 1, 1 FROM json_each(?)`,
  )
    .bind(REPOSITORY, JSON.stringify(numbers))
    .run();
  const after = await rowsRead();
  expect(after - before).toBeLessThan(10);
});
