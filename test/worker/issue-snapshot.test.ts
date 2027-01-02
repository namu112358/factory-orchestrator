/**
 * 管理画面の「Issue の状況」: 本体の Worker が置く控え（src/telemetry/issue-snapshot.ts）と、管理画面の API（src/console/status-api.ts）。
 * リポジトリ・ログイン名・題はすべて作り物
 */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { closedIn } from "../../src/console/policy-proposals-api.ts";
import type { Director } from "../../src/director/director.ts";
import { planReviewStatement } from "../../src/director/records.ts";
import { parseSnapshot } from "../../src/flow/core/issue-snapshot.ts";
import type { RunStatus } from "../../src/github/reader.ts";
import { recordReconcile, runReconcile } from "../../src/reconcile/reconcile.ts";
import { publishIssues } from "../../src/telemetry/issue-snapshot.ts";
import {
  call,
  cleanConsole,
  NOW,
  prepareConsole,
  REPOSITORY,
  seed,
  signIn,
} from "./support/console.ts";
import { Factory } from "./support/factory.ts";
import { HOUR, issueLabel } from "./support/inputs.ts";
import { GO, label, poke } from "./support/plan-flow.ts";
import { clearRecords } from "./support/records.ts";

const STATUS = "/api/accounts/acme/status";
const HIDDEN = "Acme/secret";

const clean = async () => {
  await env.DB.exec("DELETE FROM issue_snapshots");
  await env.DB.exec("DELETE FROM plan_shadow");
  await env.DB.exec("DELETE FROM runs");
  await env.DB.exec("DELETE FROM reconcile_runs");
  await env.DB.prepare("DELETE FROM repositories WHERE repository = ?").bind(HIDDEN).run();
};

const stored = () =>
  env.DB.prepare("SELECT repository, snapshot, read_at FROM issue_snapshots").all<{
    repository: string;
    snapshot: string;
    read_at: number;
  }>();

/** テストごとに、時刻を偽にして空の表から始め、後片付けをする */
const freshRecords = () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    await clearRecords();
  });
  afterEach(async () => {
    vi.useRealTimers();
    await clean();
  });
};

describe("控えを置く", () => {
  freshRecords();

  it("一覧に台帳の状態を重ね、流れに関係の無いラベルは入れず、次の回は同じ行を書き直す", async () => {
    const f = await Factory.create("live");
    f.github.labels.set(9731, new Set(["next:implement"]));
    await f.webhook(issueLabel(9731, "next:implement", f.now));
    await f.settle();
    const open = {
      issueMeta: [
        { issue: 9731, title: "動いている", people: ["dev-a"] },
        { issue: 9732, title: "台帳に無い", people: [] },
      ],
      issueLabels: [
        { issue: 9731, labels: ["next:implement", "customer-x"] },
        { issue: 9732, labels: [] },
      ],
    };
    await publishIssues(f.workerEnv(), open);
    await publishIssues(f.workerEnv(), open);
    const { results } = await stored();
    expect(results).toHaveLength(1);
    expect(results[0]?.snapshot).not.toContain("customer-x");
    const plan = await f.planOf(9731);
    expect(parseSnapshot(results[0]?.snapshot ?? null)?.issues).toMatchObject([
      { issue: 9731, title: "動いている", labels: ["next:implement"], phase: plan?.phase },
      { issue: 9732, phase: null, since: null },
    ]);
    expect(parseSnapshot(results[0]?.snapshot ?? null)?.issues[0]?.since).toBeGreaterThan(0);
  });

  it("親子と前提を控えに入れ、読めていない Issue は分からないとする", async () => {
    const f = await Factory.create("live");
    const links = {
      parent: 9,
      children: { total: 2, completed: 1 },
      blockers: { count: 2, issues: [7] },
    };
    await publishIssues(f.workerEnv(), {
      issueMeta: [1, 2].map((issue) => ({ issue, title: "題", people: [] })),
      issueLabels: [],
      issueLinks: [{ issue: 1, ...links }],
    });
    expect(parseSnapshot((await stored()).results[0]?.snapshot ?? null)?.issues).toMatchObject([
      { issue: 1, ...links },
      { issue: 2, parent: null, children: null, blockers: null },
    ]);
  });

  it("見直しが止まっている間に置き直しても、動き出す時刻を残す", async () => {
    const f = await Factory.create("live");
    const publish = () => publishIssues(f.workerEnv(), { issueMeta: [], issueLabels: [] });
    const latest = async () => parseSnapshot((await stored()).results[0]?.snapshot ?? null);
    await publish();
    expect(await latest()).toMatchObject({ stoppedUntil: null });
    await env.DB.exec(
      "UPDATE issue_snapshots SET snapshot = json_set(snapshot, '$.stoppedUntil', 123)",
    );
    await publish();
    expect(await latest()).toMatchObject({ stoppedUntil: 123 });
  });

  // limitHits は、配り直しの直後に、この関数の無い前の版が答えるとき。null は、当たっていない（空）と分ける
  it.each([
    ["restateStopped", "見直しが止まっている時刻の書き直しを頼めませんでした", []],
    ["limitHits", "書き込みの上限に当たった履歴を読めませんでした", null],
  ])("%s を呼べなくても、控えは置き、落ちない", async (method, log, hits) => {
    const f = await Factory.create("live");
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const working = f.workerEnv();
    const director = working.DIRECTOR.getByName("");
    const refusing = new Proxy(director, {
      get: (target, key) =>
        key === method
          ? () => Promise.reject(new Error("届かない（試験）"))
          : Reflect.get(target, key),
    });
    const DIRECTOR = { getByName: () => refusing } as unknown as Env["DIRECTOR"];
    await publishIssues({ ...working, DIRECTOR }, { issueMeta: [], issueLabels: [] });
    const { results } = await stored();
    expect(results).toHaveLength(1);
    expect(parseSnapshot(results[0]?.snapshot ?? null)?.limitHits).toEqual(hits);
    expect(logged.mock.calls.map(([message]) => message as string)).toEqual([log]);
    logged.mockRestore();
  });

  it("GitHub を読めなかった回は、前の控えを残す", async () => {
    const f = await Factory.create("live");
    await publishIssues(f.workerEnv(), { issueMeta: [], issueLabels: [] });
    const before = (await stored()).results;
    await publishIssues(f.workerEnv(), {});
    expect((await stored()).results).toEqual(before);
  });

  describe("控えの行が無い間に、見直しが全部止まった", () => {
    const publish = (f: Factory) =>
      publishIssues(f.workerEnv(), { issueMeta: [], issueLabels: [] });
    const until = async () =>
      parseSnapshot((await stored()).results[0]?.snapshot ?? null)?.stoppedUntil;
    /** 書き直したら分かるように、控えの時刻を 1 に替える */
    const mark = () =>
      env.DB.exec("UPDATE issue_snapshots SET snapshot = json_set(snapshot, '$.stoppedUntil', 1)");
    const nextHour = (now: number) => (Math.floor(now / HOUR) + 1) * HOUR;
    const stoppedWithoutRow = async (issue: number) => {
      const f = await Factory.create("live");
      f.extraVars = { PLAN_READS_PER_HOUR: "1" };
      await label(f, issue, GO);
      await f.settle();
      expect((await stored()).results, "控えの行は、まだ無い").toEqual([]);
      return f;
    };

    it("毎時の控えを置いた後に、動き出す時刻を書き、その後は書き直さない", async () => {
      const f = await stoppedWithoutRow(9215);
      const restart = nextHour(f.now);
      await publish(f);
      expect(await until(), "次の合図やアラームを待たない").toBe(restart);
      await mark();
      await publish(f);
      await label(f, 9216, GO);
      await f.settle(3);
      expect(f.now).toBeLessThan(restart);
      expect(await until()).toBe(1);
    });

    it("控えを置く前に早く動き出したら、時刻は入らず、書き直しを頼まれても控えに触らない", async () => {
      const f = await stoppedWithoutRow(9217);
      const restart = nextHour(f.now);
      f.extraVars = { PLAN_READS_PER_HOUR: "1000" };
      await poke(f, 9217);
      await f.settle(3);
      expect(f.now).toBeLessThan(restart);
      await publish(f);
      expect(await until()).toBeNull();
      await mark();
      await runInDurableObject(f.stub, (d: Director) => d.restateStopped());
      expect(await until()).toBe(1);
    });

    it("控えを置く前に動き出す時刻を過ぎたら、時刻は入らない", async () => {
      const f = await stoppedWithoutRow(9218);
      // 見直しを挟まずに時刻だけを進め、控えている時刻を残す
      vi.setSystemTime(nextHour(f.now));
      await publish(f);
      expect(await until()).toBeNull();
    });
  });
});

describe("一覧を読み切れなかった回の控え", () => {
  freshRecords();

  it("一覧を途中で読み切れなかった回は、前の控えと時刻が残り、開いている Issue の案を閉じたと読まない", async () => {
    const f = await Factory.create("live");
    for (let n = 1; n <= 620; n++) f.github.labels.set(n, new Set());
    const readAt = f.now;
    await publishIssues(f.workerEnv(), await runReconcile(f.workerEnv(), f.github.fetch));
    const before = (await stored()).results;
    const listed = parseSnapshot(before[0]?.snapshot ?? null)?.issues.map(({ issue }) => issue);
    expect(listed, "501 件め以降も控えに入る").toHaveLength(620);
    expect(listed).toContain(1);

    vi.setSystemTime(readAt + HOUR);
    const broken = ((input: RequestInfo | URL, init?: RequestInit) =>
      new URL(input instanceof Request ? input.url : input).searchParams.get("page") === "6"
        ? Promise.resolve(new Response(null, { status: 502 }))
        : f.github.fetch(input, init)) as typeof fetch;
    const failed = await runReconcile(f.workerEnv(), broken);
    expect(failed).toMatchObject({ status: "failed", issues: null });
    await publishIssues(f.workerEnv(), failed);
    const after = (await stored()).results;
    expect(after).toEqual(before);
    const closed = closedIn(after[0]!);
    expect(closed({ issue: 1, updated_at: readAt - 1 } as Parameters<typeof closed>[0])).toBe(
      false,
    );
  });
});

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
const put = (repository: string, issues: unknown[], over: object = {}) =>
  env.DB.prepare("INSERT INTO issue_snapshots VALUES (?, ?, ?)")
    .bind(repository, JSON.stringify({ autoRefine: true, issues, ...over }), NOW)
    .run();
const review = (repository: string, issue: number, at: number, over: object = {}) =>
  planReviewStatement(env.DB, repository, {
    kind: "plan-review",
    id: crypto.randomUUID(),
    issue,
    at,
    cause: "touch",
    outcome: "ok",
    detail: null,
    calls: 1,
    phase: "human-wait",
    wait: "answer",
    job: null,
    actions: null,
    nextAt: null,
    run: null,
    statusName: null,
    statusCategory: null,
    readMs: 1,
    totalMs: 1,
    ...over,
  }).run();
const live = () => env.DB.prepare("UPDATE repositories SET mode = 'live'").run();

describe("Issue の状況の API の PR", () => {
  beforeAll(prepareConsole);
  afterEach(async () => {
    await cleanConsole();
    await clean();
  });

  it("Issue の PR を、開いているもの、無ければ最新のもので返す", async () => {
    await seed();
    await live();
    await put(REPOSITORY, [listed(1), listed(2), listed(3)]);
    const pull = env.DB.prepare(
      "INSERT INTO pull_requests (repository, pr, issue, closed_at) VALUES (?, ?, ?, ?)",
    );
    await env.DB.batch([
      pull.bind(REPOSITORY.toUpperCase(), 11, 1, null),
      pull.bind(REPOSITORY, 12, 1, NOW),
      pull.bind(REPOSITORY, 13, 2, NOW),
      pull.bind(REPOSITORY.toLowerCase(), 14, 2, NOW),
      pull.bind("other/tool", 15, 3, null),
    ]);
    const answer = await call(STATUS, await signIn("code-a"));
    const issues = [
      { issue: 1, pr: 11 },
      { issue: 2, pr: 14 },
      { issue: 3, pr: null },
    ];
    expect(await answer.json()).toMatchObject({
      repositories: [{ repository: REPOSITORY, issues }],
    });
  });
});

type Body = { repositories: { repository: string; read_at: number; issues: unknown[] }[] };
const read = async (code: string) => {
  const response = await call(STATUS, await signIn(code));
  expect(response.status).toBe(200);
  return (await response.json()) as Body;
};

describe("Issue の状況の API の、一覧を読み切れなかった知らせ", () => {
  beforeAll(prepareConsole);
  afterEach(async () => {
    await cleanConsole();
    await clean();
  });

  it("直近 3 時間の最後の突き合わせが一覧を読み切れなかったときだけ、控えの有無に関わらず知らせる", async () => {
    await seed();
    await live();
    const ran = (status: RunStatus, ago: number, repository = REPOSITORY) =>
      recordReconcile(
        { ...env, GITHUB_REPOSITORY: repository } as unknown as Env,
        NOW - ago * HOUR,
        NOW,
        { status, detail: null, apiCalls: 0, issues: null },
        { forwarded: 0, failed: 0, skipped: 0, more: false },
      );
    const unread = async () => (await read("code-a")).repositories[0];
    expect(await unread()).toMatchObject({ read_at: null, list_unread: false });
    await ran("failed", 4);
    await ran("failed", 0, HIDDEN);
    expect(await unread(), "古い記録と、ほかのリポジトリの記録").toMatchObject({
      list_unread: false,
    });
    await ran("failed", 2, REPOSITORY.toUpperCase());
    expect(await unread()).toMatchObject({ read_at: null, list_unread: true });
    await put(REPOSITORY, [listed(1)]);
    expect(await unread()).toMatchObject({
      read_at: NOW,
      list_unread: true,
      issues: [{ issue: 1 }],
    });
    await ran("ok", 1);
    expect(await unread(), "次の回で読み切れた").toMatchObject({ list_unread: false });
    for (const status of ["rate-limited", "skipped"] as const) {
      await env.DB.exec("DELETE FROM reconcile_runs");
      await ran(status, 0);
      expect(await unread(), status).toMatchObject({ list_unread: true });
    }
  });
});

describe("Issue の状況の API", () => {
  beforeAll(prepareConsole);
  afterEach(async () => {
    await cleanConsole();
    await clean();
  });

  it("見直しが止まっている時刻は、今より後だけを返す。項目が無い・読めない控えでも、一覧は出す", async () => {
    await seed();
    await live();
    const cases: [object, number | null][] = [
      [{ stoppedUntil: NOW + 1 }, NOW + 1],
      [{ stoppedUntil: NOW }, null],
      [{ stoppedUntil: null }, null],
      [{ stoppedUntil: "soon" }, null],
      [{}, null],
    ];
    for (const [over, until] of cases) {
      await env.DB.exec("DELETE FROM issue_snapshots");
      await put(REPOSITORY, [listed(1)], over);
      const { repositories } = await read("code-a");
      const shown = repositories.find((r) => r.repository === REPOSITORY);
      expect(shown, JSON.stringify(over)).toMatchObject({
        stopped_until: until,
        issues: [{ issue: 1 }],
      });
    }
  });

  it("控えの後に始まった動かし直しと、次の時刻を出す", async () => {
    await seed();
    await live();
    await put(REPOSITORY, [listed(1, { phase: "approve-wait" }), listed(2)]);
    const retry = { tries: 1, nextAt: NOW + 60_000, empty: false };
    const update = { type: "update-branch", issue: 1, pr: 9, sha: "a", retry };
    await review(REPOSITORY, 1, NOW + 5, {
      phase: "review-wait",
      wait: null,
      actions: JSON.stringify([{ type: "close", issue: 1 }, update]),
    });
    await review(REPOSITORY, 1, NOW + 9, { phase: "approve-wait", wait: null, actions: "[]" });
    const { repositories } = await read("code-a");
    const shown = repositories.find((r) => r.repository === REPOSITORY);
    expect(shown?.issues).toMatchObject([
      { issue: 1, place: "running", retry_at: retry.nextAt },
      { issue: 2, retry_at: null },
    ]);
  });

  it("同時に進める数の、どの仕事に入るかと担当者を出す。bot は担当者と読まない", async () => {
    await seed();
    await live();
    await put(REPOSITORY, [
      listed(1),
      listed(2, { people: ["helper[bot]"], phase: "refining" }),
      listed(3, { people: [], phase: "approve-wait" }),
      listed(4, { phase: "implement-wait" }),
    ]);
    const { repositories } = await read("code-a");
    expect(repositories.find((r) => r.repository === REPOSITORY)?.issues).toMatchObject([
      { issue: 1, slot: "implement", waits_slot: null, owner: "dev-a" },
      { issue: 2, slot: "refine-priority", owner: null },
      { issue: 3, slot: null, owner: null },
      { issue: 4, slot: null, waits_slot: "implement" },
    ]);
  });

  it("控えより後の見直しだけを重ね、閉じた Issue を除く", async () => {
    await seed();
    await live();
    await put(REPOSITORY, [listed(1), listed(2), listed(3)]);
    await review(REPOSITORY, 1, NOW - 1);
    await review(REPOSITORY, 2, NOW + 5);
    await review(REPOSITORY, 3, NOW + 5, { phase: "done", wait: null });
    // ほかのリポジトリの同じ番号・読めなかった見直しは重ねない
    await review("other/tool", 1, NOW + 5);
    await review(REPOSITORY, 1, NOW + 5, { outcome: "failed", phase: null, wait: null });
    const { repositories } = await read("code-a");
    expect(repositories).toMatchObject([
      {
        repository: REPOSITORY,
        mode: "live",
        read_at: NOW,
        last_fired_at: null,
        issues: [
          { issue: 1, title: "題 1", place: "running", since: 1 },
          { issue: 2, place: "person", since: NOW + 5, people: ["dev-a"] },
        ],
      },
    ]);
    expect(repositories[0]?.issues).toHaveLength(2);
  });

  it("台帳の行と記録で大文字と小文字が違っても、新しいほうの控え・見直し・最後の起動を見つける", async () => {
    await seed();
    await live();
    const recorded = REPOSITORY.toUpperCase();
    expect(recorded).not.toBe(REPOSITORY);
    await put(recorded, [listed(1)]);
    await env.DB.prepare("INSERT INTO issue_snapshots VALUES (?, ?, ?)")
      .bind(REPOSITORY.toLowerCase(), JSON.stringify({ autoRefine: true, issues: [] }), NOW - 1)
      .run();
    await review(recorded, 1, NOW + 5);
    await env.DB.prepare(
      "INSERT INTO runs (repository, issue, run, requested_at, fired_at) VALUES (?, 1, 1, 1, 2)",
    )
      .bind(recorded)
      .run();
    expect((await read("code-a")).repositories).toMatchObject([
      {
        repository: REPOSITORY,
        read_at: NOW,
        last_fired_at: 2,
        issues: [{ issue: 1, place: "person" }],
      },
    ]);
  });

  it("見られないリポジトリは、名前も題も出さない", async () => {
    await seed();
    await env.DB.prepare(
      "INSERT INTO repositories (repository, mode, settings, updated_at) VALUES (?, 'live', '{}', 0)",
    )
      .bind(HIDDEN)
      .run();
    await put(HIDDEN, [listed(1, { title: "秘密の題" })]);
    expect(JSON.stringify(await read("code-a"))).toContain("秘密の題");
    for (const code of ["code-external", "code-admin-external"]) {
      const text = JSON.stringify(await read(code));
      expect(text).toContain(REPOSITORY);
      expect(text).not.toContain("秘密の題");
      expect(text).not.toContain("secret");
    }
    expect((await call(STATUS, await signIn("code-outsider"))).status).toBe(403);
  });

  it("控えがまだ無い・読めないリポジトリは、読んだ時刻を空で返す。書き込みは受けない", async () => {
    await seed();
    expect((await read("code-a")).repositories).toMatchObject([{ read_at: null, issues: [] }]);
    await env.DB.prepare("INSERT INTO issue_snapshots VALUES (?, '{}', ?)")
      .bind(REPOSITORY, NOW)
      .run();
    expect((await read("code-a")).repositories).toMatchObject([{ read_at: null, issues: [] }]);
    const who = await signIn("code-a");
    expect((await call(STATUS, { ...who, method: "PUT", body: {} })).status).toBe(405);
  });
});
