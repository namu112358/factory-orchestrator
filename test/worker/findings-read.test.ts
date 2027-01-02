/** 見直しが、AI の回の PR に残る返信の無い指摘を読む所（選び方は test/core/unanswered-findings.test.ts）。値はすべて作り物 */
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Director } from "../../src/director/director.ts";
import { initPlanTables, loadLedger, saveLedger } from "../../src/director/plan-store.ts";
import type { RateLimit } from "../../src/github/core/rate-limit.ts";
import { readObserved } from "../../src/github/observe.ts";
import { DEFAULT_NAMING } from "../../src/repository/core/naming.ts";
import { Factory } from "./support/factory.ts";
import { FAKE_REPOSITORY, FakeGithub } from "./support/fake-github.ts";
import {
  checks,
  fires,
  implemented,
  label,
  openPull,
  poke,
  PR,
  SHA,
  start,
} from "./support/plan-flow.ts";
import { clearRecords } from "./support/records.ts";

const ENV = { GITHUB_READ_TOKEN: "read-token", GITHUB_REPOSITORY: FAKE_REPOSITORY };
const ISSUE = 41;
const PULL = PR(ISSUE);
const at = (minute: number) => new Date(Date.UTC(2031, 0, 6, 9, minute)).toISOString();

const comment = (login: string, type = "User", minute = 0) => ({
  fullDatabaseId: "1",
  createdAt: at(minute),
  lastEditedAt: null,
  url: "https://github.test/1",
  body: "文",
  author: { type, login },
});
const thread = (id: string, comments: unknown[], hasNextPage = false) => ({
  id,
  isResolved: false,
  isOutdated: false,
  path: "src/a.ts",
  line: 3,
  diffSide: "RIGHT",
  comments: { pageInfo: { hasNextPage }, nodes: comments },
});
const review = (id: number, body: string, login = "dev-a", minute = 1) => ({
  id,
  state: "COMMENTED",
  body,
  commit_id: SHA(ISSUE),
  submitted_at: at(minute),
  author_association: "NONE",
  user: { login, type: login.endsWith("[bot]") ? "Bot" : "User" },
});

/** 検査が終わった、AI の回の PR */
function world(): FakeGithub {
  const g = new FakeGithub({ [ISSUE]: [] });
  openPull({ github: g } as Factory, ISSUE, SHA(ISSUE));
  checks({ github: g } as Factory, SHA(ISSUE), "success");
  g.reviewThreads.set(PULL, [thread("t1", [comment("pullfrog", "Bot", 5)])]);
  return g;
}

type From = NonNullable<Parameters<typeof readObserved>[4]>;
const observed = (g: FakeGithub, from: From = {}, fetcher: typeof fetch = g.fetch) =>
  readObserved(ENV, ISSUE, DEFAULT_NAMING, fetcher, {
    aiPull: () => true,
    isWriter: (login) => Promise.resolve({ writer: login === "dev-a", asked: false }),
    ...from,
  });

/** 1 ページめのレビュー。次のページがある */
const firstReviews = () =>
  Response.json([review(21, "")], {
    headers: { link: `<https://api.test/x?page=2>; rel="next"` },
  });

/** 1 ページめのスレッド（t0）。次のページがある */
async function firstThreads(response: Response): Promise<Response> {
  const text = (await response.text())
    .replace('"hasNextPage":false,"endCursor":null', '"hasNextPage":true,"endCursor":"c1"')
    .replace('"t1"', '"t0"');
  return new Response(text, { headers: response.headers });
}

/** レビューとスレッドを、2 ページに分けて返す */
function twoPages(g: FakeGithub): typeof fetch {
  let threadPages = 0;
  return async (input, init) => {
    const { pathname, searchParams } = new URL(String(input));
    if (pathname.endsWith("/reviews"))
      return searchParams.get("page") === "2"
        ? Response.json([review(22, "後ろのページ")])
        : firstReviews();
    if (pathname.endsWith("/comments")) return Response.json([]);
    const response = await g.fetch(input, init);
    const first = pathname === "/graphql" && threadPages++ === 0;
    return first ? firstThreads(response) : response;
  };
}

const asksThreads = (g: FakeGithub) => g.calls.filter((c) => c.method === "QUERY").length;

describe("返信の無い指摘を、GitHub から読む", () => {
  it("返信の無いスレッドと本文の ID と、最後に付いた時刻を持たせる。答えたものと、権限の無い人のものは入れない", async () => {
    const g = world();
    g.reviewThreads
      .get(PULL)
      ?.push(
        thread("t2", [comment("pullfrog", "Bot"), comment("dev-a")]),
        thread("t3", [comment("stranger")]),
      );
    g.reviews.set(PULL, [review(11, "直して"), review(12, "これも"), review(13, "", "dev-a")]);
    const mark = "<!-- routines-metrics:review-reply review=12 run=2 -->\n直しました";
    const reply = { body: mark, created_at: at(9), user: { login: "dev-a", type: "User" } };
    const read = await observed(g, {}, (input, init) =>
      new URL(String(input)).pathname.endsWith(`/issues/${PULL}/comments`)
        ? Promise.resolve(Response.json([reply]))
        : g.fetch(input, init),
    );
    expect(read.observed?.pull?.findings).toEqual({
      ids: ["thread:t1", "review:11"],
      lastAt: Date.parse(at(5)),
    });
    expect(read.detail).toBeNull();
  });

  it("本文の指摘が無ければコメントは読まない。0 件は、不明と分ける", async () => {
    const g = world();
    g.reviewThreads.clear();
    const read = await observed(g);
    expect(read.observed?.pull?.findings).toEqual({ ids: [], lastAt: null });
    expect(g.calls.some((c) => c.path.endsWith("/comments"))).toBe(false);
  });

  it("レビューとスレッドは、次のページも読む", async () => {
    const g = world();
    const read = await observed(g, {}, twoPages(g));
    expect(read.observed?.pull?.findings?.ids).toEqual(["thread:t0", "thread:t1", "review:22"]);
  });

  it("GraphQL の枠の残りは渡さず、読む回数にも数えない", async () => {
    const g = world();
    const seen: RateLimit[] = [];
    const rate = (left: string, resource: string) => ({
      "x-ratelimit-limit": "5000",
      "x-ratelimit-remaining": left,
      "x-ratelimit-reset": "1798398000",
      "x-ratelimit-resource": resource,
    });
    const read = await observed(g, { onRateLimit: (r) => seen.push(r) }, async (input, init) => {
      const { body, headers } = await g.fetch(input, init);
      const graphql = new URL(String(input)).pathname === "/graphql";
      return new Response(body, {
        headers: {
          ...Object.fromEntries(headers),
          ...(graphql ? rate("1", "graphql") : rate("4000", "core")),
        },
      });
    });
    expect(read.observed?.pull?.findings?.ids).toEqual(["thread:t1"]);
    expect(new Set(seen.map((r) => r.remaining))).toEqual(new Set([4000]));
    expect(seen).toHaveLength(read.calls);
  });
});

describe("読まないときと、読めないとき", () => {
  const pending = (g: FakeGithub) =>
    checks({ github: g } as Factory, SHA(ISSUE), "success", "pending");
  it.each<[string, From, (g: FakeGithub) => void]>([
    ["AI の回が作った PR でない", { aiPull: () => false }, () => {}],
    ["レビューの合否が終わっていない", {}, pending],
    [
      "付くはずの門のチェックが欠けている",
      { knownGates: ["Codacy Static Code Analysis"] },
      () => {},
    ],
    ["PR が閉じている", {}, (g) => Object.assign(g.pulls[0] ?? {}, { state: "closed" })],
  ])("%s なら読まない", async (_name, from, change) => {
    const g = world();
    change(g);
    const read = await observed(g, from);
    expect(read).toMatchObject({ outcome: "ok", observed: { pull: { number: PULL } } });
    expect(read.observed?.pull).not.toHaveProperty("findings");
    expect(asksThreads(g)).toBe(0);
  });

  it.each<[string, From, (g: FakeGithub) => void]>([
    ["GraphQL が誤りを返す（上限も）", {}, (g) => (g.graphqlErrors = [{ message: "limit" }])],
    [
      "最後まで読めないスレッドがある",
      {},
      (g) => g.reviewThreads.set(PULL, [thread("t1", [comment("dev-a")], true)]),
    ],
    ["レビューの行を読めない", {}, (g) => g.reviews.set(PULL, [{ state: "COMMENTED" }])],
    [
      "書き込みの権限を聞けない",
      { isWriter: () => Promise.resolve({ writer: null, asked: true }) },
      (g) => g.reviewThreads.set(PULL, [thread("t1", [comment("dev-a")])]),
    ],
  ])("%s なら、見直しは続け、指摘だけを不明にする", async (_name, from, change) => {
    const g = world();
    change(g);
    const read = await observed(g, from);
    expect(read).toMatchObject({
      outcome: "ok",
      detail: expect.stringContaining("返信の無い指摘は不明です") as string,
      observed: { pull: { ci: { state: "success" }, findings: null } },
    });
  });

  it.each([
    ["RATE_LIMITED", "スレッドの答えを読めません: RATE_LIMITED"],
    ["FORBIDDEN", "スレッドの答えを読めません: FORBIDDEN"],
    [undefined, "スレッドの答えを読めません"],
  ])("GraphQL の誤りの種類（%s）を、不明の理由に残す", async (type, reason) => {
    const g = world();
    g.graphqlErrors = [{ ...(type === undefined ? {} : { type }), message: "秘密かもしれない文" }];
    const read = await observed(g);
    expect(read.detail).toBe(`返信の無い指摘は不明です（${reason}）`);
  });

  it("読む間に頭の commit が替わったら、不明にする", async () => {
    const g = world();
    const read = await observed(g, {}, (input, init) => {
      if (new URL(String(input)).pathname === "/graphql")
        Object.assign(g.pulls[0] ?? {}, { sha: SHA(99) });
      return g.fetch(input, init);
    });
    expect(read.observed?.pull).toMatchObject({ headSha: SHA(ISSUE), findings: null });
  });
});

/** 回の行に残した指摘の列（回の順） */
const savedFindings = (f: Factory, issue: number) =>
  runInDurableObject(f.stub, (_instance: Director, state) =>
    state.storage.sql
      .exec<{ findings: string | null }>(
        "SELECT findings FROM plan_runs WHERE issue = ? ORDER BY run",
        issue,
      )
      .toArray()
      .map((r) => r.findings),
  );

describe("オーケストレーターの見直しで読む", () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    await clearRecords();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("コメントだけのレビューが届くと見直して読む。番は変わらず、直しも起動しない", async () => {
    const f = await Factory.create("live");
    await implemented(f, 9851);
    checks(f, SHA(9851), "success");
    await poke(f, 9851);
    await f.settle();
    const before = { plan: await f.planOf(9851), asked: asksThreads(f.github) };
    const pull = { ref: "claude/issue-9851", sha: SHA(9851), repo: { full_name: FAKE_REPOSITORY } };
    await f.webhook({
      event: "pull_request_review",
      payload: {
        action: "submitted",
        review: {
          ...review(31, "ここを直して"),
          state: "commented",
          commit_id: SHA(9851),
          submitted_at: new Date(f.now).toISOString(),
        },
        pull_request: { number: PR(9851), head: pull, base: { ...pull, ref: "main" } },
        sender: { login: "dev-a" },
      },
    });
    await f.settle();
    expect(asksThreads(f.github)).toBeGreaterThan(before.asked);
    expect((await f.planOf(9851))?.phase).toBe(before.plan?.phase);
    expect(fires(f, 9851)).toHaveLength(1);
  });

  it("指摘を読めなくても、落ちた検査の直しは起動する", async () => {
    const f = await Factory.create("live");
    await implemented(f, 9852);
    f.github.graphqlErrors = [{ message: "limit" }];
    checks(f, SHA(9852), "failure", "success");
    await poke(f, 9852);
    await f.settle();
    expect(asksThreads(f.github)).toBeGreaterThan(0);
    expect(fires(f, 9852)).toHaveLength(2);
    expect(await savedFindings(f, 9852)).toEqual([null, null]);
  });

  it("直しの回を頼むと、その時点の指摘の ID が回の行に残る。後から付いた指摘は足さない", async () => {
    const f = await Factory.create("live");
    await implemented(f, 9855);
    f.github.reviewThreads.set(PR(9855), [thread("t1", [comment("pullfrog", "Bot")])]);
    checks(f, SHA(9855), "failure", "success");
    await poke(f, 9855);
    await f.settle();
    expect(fires(f, 9855)).toHaveLength(2);
    f.github.reviewThreads.get(PR(9855))?.push(thread("t2", [comment("pullfrog", "Bot")]));
    await poke(f, 9855);
    await f.settle();
    expect(await savedFindings(f, 9855)).toEqual([null, '["thread:t1"]']);
  });

  it("前の版の plan_runs に列を足し、前の行と壊れた行は不明と読む。0 件と ID は、書いて読み戻せる", async () => {
    const f = await Factory.create("live");
    await implemented(f, 9856);
    await runInDurableObject(f.stub, (_instance: Director, state) => {
      const { sql } = state.storage;
      sql.exec("ALTER TABLE plan_runs DROP COLUMN findings");
      initPlanTables(sql);
      initPlanTables(sql);
      const before = loadLedger(sql, 9856);
      expect(before.runs).toHaveLength(1);
      expect(before.runs[0]).not.toHaveProperty("findings");
      for (const findings of [[], ["thread:t1", "review:11"]] as const) {
        const marked = { ...before, runs: before.runs.map((r) => ({ ...r, findings })) };
        saveLedger(sql, marked);
        expect(loadLedger(sql, 9856)).toStrictEqual(marked);
      }
      sql.exec("UPDATE plan_runs SET findings = '{' WHERE issue = 9856");
      expect(loadLedger(sql, 9856)).toStrictEqual(before);
    });
  });

  it("実装の回が PR を作らずに終わった後に、人と進めるセッションが開いた PR では読まない", async () => {
    const f = await Factory.create("live");
    const token = await start(f, 9854);
    expect(await f.done(9854, 1, "failed", token)).toBe(200);
    await f.settle();
    openPull(f, 9854, SHA(9854));
    checks(f, SHA(9854), "success");
    await poke(f, 9854);
    await f.settle();
    expect(f.github.calls.some((c) => c.path.endsWith("/check-runs"))).toBe(true);
    expect(asksThreads(f.github)).toBe(0);
  });

  it("AI の実装の回の無い PR（人と進めるセッション）では読まない", async () => {
    const f = await Factory.create("live");
    openPull(f, 9853, SHA(9853));
    checks(f, SHA(9853), "success");
    await label(f, 9853, []);
    await f.settle();
    expect(f.github.calls.some((c) => c.path.endsWith("/check-runs"))).toBe(true);
    expect(asksThreads(f.github)).toBe(0);
  });
});
