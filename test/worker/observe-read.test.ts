/**
 * オーケストレーターの見直しの読み（readObserved）と書き手の権限（fetchWriter）が、GitHub に届かない・誤りを返すときに何を返すか。
 * Issue・PR・トークンはどれも作り物。
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import type { RateLimit, TokenSource } from "../../src/github/core/rate-limit.ts";
import { readObserved } from "../../src/github/observe.ts";
import { forgetReadTokens } from "../../src/github/read-token.ts";
import { fetchWriter } from "../../src/github/writer.ts";
import { MERGIFY } from "../../src/repository/core/merge-queue.ts";
import { DEFAULT_NAMING, parseNaming } from "../../src/repository/core/naming.ts";
import { testAppPem } from "./support/app-key.ts";
import { FAKE_REPOSITORY, FakeGithub } from "./support/fake-github.ts";

const ENV = { GITHUB_READ_TOKEN: "read-token", GITHUB_REPOSITORY: FAKE_REPOSITORY };
/** トークンが無い・リポジトリの名前が無い・名前の形でない */
const UNSET = [
  { GITHUB_REPOSITORY: FAKE_REPOSITORY },
  { GITHUB_READ_TOKEN: "read-token" },
  { ...ENV, GITHUB_REPOSITORY: "x" },
];
const ISSUE = 41;
const PULL = 141;
const SHA = "a".repeat(40);

afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * Issue と、通った・列から外れた PR（Ready）。見直しは 7 回読む（Issue・PR の一覧・チェック・レビュー・PR 1 つ・出来事・比べる答え）
 */
function passedPull(): FakeGithub {
  const g = new FakeGithub({ [ISSUE]: [] });
  g.pulls.push({
    number: PULL,
    ref: `claude/issue-${ISSUE}`,
    sha: SHA,
    state: "open",
    draft: false,
    mergedAt: null,
  });
  const done = (name: string, slug?: string) => ({
    name,
    status: "completed",
    conclusion: "success",
    ...(slug ? { app: { slug } } : {}),
  });
  g.checks.set(SHA, [
    done("check"),
    done("pr-title"),
    done("pullfrog-approval", "pullfrog"),
    {
      ...done(MERGIFY.check, "mergify"),
      conclusion: "neutral",
      output: { title: MERGIFY.leftTitles[0] ?? null },
    },
  ]);
  return g;
}

/** 道が hit に当たる呼び出しだけ answer を返し、ほかは偽の GitHub に渡す */
const answering =
  (g: FakeGithub, hit: (path: string) => boolean, answer: () => Promise<Response>) =>
  (input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
    hit(new URL(String(input)).pathname) ? answer() : g.fetch(input, init);

const isIssue = (path: string) => path.endsWith(`/issues/${ISSUE}`);

describe("オーケストレーターの見直しの読み（readObserved）", () => {
  it("通った・列から外れた PR は、8 回読んで今の姿を返す", async () => {
    const g = passedPull();
    const read = await readObserved(ENV, ISSUE, DEFAULT_NAMING, g.fetch);
    expect(read).toMatchObject({ outcome: "ok", detail: null, calls: 8 });
    expect(read.observed?.pull).toMatchObject({ number: PULL, queueLeft: true });
  });

  it.each([
    ["既定のブランチ", "main", "main"],
    ["別のブランチ", "claude/issue-40", "claude/issue-40"],
    ["読めない値", 1, "main"],
  ])("向き先が%sの PR の遅れは、%s → %s と比べて読む。読む回数は同じ", async (_name, ref, base) => {
    const g = passedPull();
    const list = async () => {
      const answer = await g.fetch(
        `https://api.github.com/repos/${FAKE_REPOSITORY}/pulls?head=owner:claude/issue-${ISSUE}&state=all`,
      );
      g.calls.length = 0;
      const pulls = await answer.json<object[]>();
      const side = { ref, repo: { full_name: FAKE_REPOSITORY } };
      return Response.json(pulls.map((pull) => ({ ...pull, base: side })));
    };
    const fetcher = answering(g, (p) => p.endsWith("/pulls"), list);
    const read = await readObserved(ENV, ISSUE, DEFAULT_NAMING, fetcher);
    expect(read).toMatchObject({ outcome: "ok", calls: 8 });
    expect(paths(g).filter((p) => p.startsWith("/compare/"))).toEqual([
      `/compare/${base}...${SHA}`,
    ]);
  });

  it("読みのトークンかリポジトリの名前が無ければ、GitHub を呼ばずに skipped", async () => {
    const g = passedPull();
    for (const env of UNSET)
      expect(await readObserved(env, ISSUE, DEFAULT_NAMING, g.fetch)).toMatchObject({
        outcome: "skipped",
        calls: 0,
        observed: null,
      });
    expect(g.calls).toEqual([]);
  });

  it.each([
    ["issues", isIssue],
    ["pulls", (p: string) => p.endsWith("/pulls")],
    ["check-runs", (p: string) => p.endsWith("/check-runs")],
    ["reviews", (p: string) => p.endsWith("/reviews")],
    ["pulls", (p: string) => p.endsWith(`/pulls/${PULL}`)],
    ["events", (p: string) => p.endsWith("/events")],
    ["compare", (p: string) => p.includes("/compare/")],
  ])("%s を読めなければ failed で、文に読んだ答えの種類を入れる", async (kind, hit) => {
    const g = passedPull();
    const fail = () => Promise.resolve(Response.json({ message: "boom" }, { status: 500 }));
    const read = await readObserved(ENV, ISSUE, DEFAULT_NAMING, answering(g, hit, fail));
    expect(read).toMatchObject({
      outcome: "failed",
      detail: `GitHub の API が 500 を返しました（${kind}）`,
      observed: null,
    });
  });
});

/** 呼ばれた道から、リポジトリまでを除いたもの（呼ばれた順） */
const paths = (g: FakeGithub) =>
  g.calls.map((c) => c.path.replace(`/repos/${FAKE_REPOSITORY}`, ""));

/** PR の一覧を `head=` で絞って読んだブランチ（読んだ順） */
const headsRead = (g: FakeGithub) =>
  g.queries
    .filter((q) => q.path.endsWith("/pulls"))
    .map((q) => new URLSearchParams(q.query).get("head"));

/** 権限を聞くことになる人（author_association で数えない）の、頭の commit への「変更を求める」 */
const outsiderReview = (login: string) => ({
  state: "CHANGES_REQUESTED",
  commit_id: SHA,
  submitted_at: "2026-12-16T00:00:00Z",
  author_association: "NONE",
  user: { login },
});

describe("オーケストレーターの見直しが読むブランチ", () => {
  // 既定の形（claude/issue-<番号>）は、設定に書かなくても読む
  const byLogin = parseNaming({ ISSUE_BRANCH: "{login}/issue-{issue}" }).naming;

  it("{login} を含む形は、回の持ち主・担当者・知っているブランチから作り、重ねずに読む", async () => {
    const g = new FakeGithub({ [ISSUE]: [] });
    g.issueAssignees.set(ISSUE, ["dev-b", "dev-a"]);
    const read = await readObserved(ENV, ISSUE, byLogin, g.fetch, {
      logins: ["dev-a"],
      knownRefs: [`dev-c/issue-${ISSUE}-r2`, `dev-b/issue-${ISSUE}`, "dev-c/issue-999"],
    });
    expect(headsRead(g)).toEqual([
      `owner:dev-a/issue-${ISSUE}`,
      `owner:dev-b/issue-${ISSUE}`,
      `owner:claude/issue-${ISSUE}`,
      `owner:dev-c/issue-${ISSUE}-r2`,
    ]);
    expect(read).toMatchObject({ outcome: "ok", calls: 5 });
  });

  it("{login} を含む形で、人が分からなければ、{login} を含まない形だけを読む", async () => {
    const g = new FakeGithub({ [ISSUE]: [] });
    g.defaultAssignee = null;
    const read = await readObserved(ENV, ISSUE, byLogin, g.fetch);
    expect(headsRead(g)).toEqual([`owner:claude/issue-${ISSUE}`]);
    expect(read).toMatchObject({ outcome: "ok", calls: 2, observed: { pull: null } });
  });
});

describe("オーケストレーターの見直しが、PR のチェックとレビューを読むとき", () => {
  it.each([
    ["PR が無い", null],
    ["PR がマージされた", "2026-12-16T00:00:00Z"],
  ])("%s ときは読まず、レビューした人の権限も聞かない", async (_name, mergedAt) => {
    const g = passedPull();
    g.reviews.set(PULL, [outsiderReview("someone")]);
    if (mergedAt === null) g.pulls.length = 0;
    else Object.assign(g.pulls[0] ?? {}, { state: "closed", mergedAt });
    const isWriter = vi.fn(() => Promise.resolve({ writer: true, asked: true }));
    const read = await readObserved(ENV, ISSUE, DEFAULT_NAMING, g.fetch, { isWriter });
    expect(paths(g)).toEqual([`/issues/${ISSUE}`, "/pulls"]);
    expect(isWriter).not.toHaveBeenCalled();
    expect(read).toMatchObject({ outcome: "ok", calls: 2 });
  });

  it("チェック → レビュー → レビューした人の権限 → 衝突の順に読み、実際に聞いた権限だけを、途中で失敗しても数える", async () => {
    const g = passedPull();
    g.reviews.set(PULL, [outsiderReview("asked"), outsiderReview("remembered")]);
    const isWriter = (login: string) => {
      g.calls.push({ method: "ASK", path: login });
      return Promise.resolve({ writer: false, asked: login === "asked" });
    };
    const conflict = `/pulls/${PULL}`;
    const read = await readObserved(
      ENV,
      ISSUE,
      DEFAULT_NAMING,
      answering(
        g,
        (p) => p.endsWith(conflict),
        () => {
          g.calls.push({ method: "GET", path: conflict });
          return Promise.resolve(Response.json({ message: "boom" }, { status: 500 }));
        },
      ),
      { isWriter },
    );
    expect(paths(g)).toEqual([
      `/issues/${ISSUE}`,
      "/pulls",
      `/commits/${SHA}/check-runs`,
      `/commits/${SHA}/statuses`,
      `/pulls/${PULL}/reviews`,
      "asked",
      "remembered",
      conflict,
    ]);
    // GitHub への要求 6 回と、聞いた権限 1 回
    expect(read).toMatchObject({ outcome: "failed", calls: 7, observed: null });
  });
});

describe("頭の commit のチェックが 100 件を超えるとき", () => {
  const run = (name: string, conclusion: string, at: string) => ({
    name,
    status: "completed",
    conclusion,
    started_at: at,
  });

  /** 通った PR のチェックを足して total 件にし、最後の 1 件を、流し直して落ちた CI のチェックにする */
  function manyChecks(total: number): FakeGithub {
    const g = passedPull();
    const runs = g.checks.get(SHA) ?? [];
    while (runs.length < total - 1)
      runs.push(run(`job-${runs.length}`, "success", "2026-12-16T00:00:00Z"));
    runs.push(run("check", "failure", "2026-12-16T01:00:00Z"));
    return g;
  }

  const checkPages = (g: FakeGithub) =>
    g.queries
      .filter((q) => q.path.endsWith("/check-runs"))
      .map((q) => new URLSearchParams(q.query).get("page"));

  it.each([
    [100, [null]],
    [101, [null, "2"]],
    [201, [null, "2", "3"]],
  ])("%i 件なら全部のページを読み、後ろの落ちた CI を数える", async (total, pages) => {
    const g = manyChecks(total);
    const read = await readObserved(ENV, ISSUE, DEFAULT_NAMING, g.fetch);
    expect(checkPages(g)).toEqual(pages);
    expect(read).toMatchObject({ outcome: "ok", calls: g.calls.length });
    expect(read.observed?.pull).toMatchObject({ ci: { state: "failure" } });
  });

  it.each([
    [
      "500",
      () => Response.json({ message: "boom" }, { status: 500 }),
      "GitHub の API が 500 を返しました（check-runs）",
    ],
    [
      "check_runs の無い 200",
      () => Response.json({ total_count: 101 }),
      "GitHub の API の答えを読めません（check-runs）",
    ],
    [
      "check_runs が配列でない 200",
      () => Response.json({ check_runs: {} }),
      "GitHub の API の答えを読めません（check-runs）",
    ],
  ])("2 ページめが %s なら、読めた分で決めずに failed", async (_, second, detail) => {
    const g = manyChecks(101);
    const fetcher = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
      new URL(String(input)).searchParams.get("page") === "2"
        ? Promise.resolve(second())
        : g.fetch(input, init);
    const read = await readObserved(ENV, ISSUE, DEFAULT_NAMING, fetcher);
    // Issue・PR の一覧・チェックの 2 ページ
    expect(read).toMatchObject({ outcome: "failed", detail, calls: 4, observed: null });
  });
});

describe("オーケストレーターの見直しの読みの誤りの種類", () => {
  it.each([
    [404, {}, "not-found"],
    [410, {}, "not-found"],
    [429, {}, "rate-limited"],
    [403, { "x-ratelimit-remaining": "0" }, "rate-limited"],
    [403, { "x-ratelimit-remaining": "12" }, "failed"],
  ] as const)("Issue が %d（%o）なら %s", async (status, headers, outcome) => {
    const g = passedPull();
    const answer = () => Promise.resolve(Response.json({ message: "x" }, { status, headers }));
    const read = await readObserved(ENV, ISSUE, DEFAULT_NAMING, answering(g, isIssue, answer));
    expect(read).toMatchObject({ outcome, calls: 1, observed: null });
  });

  it("移された Issue（番号の違う Issue が返る）は、PR を読まずに not-found", async () => {
    const g = passedPull();
    g.unreadable.set(ISSUE, { movedTo: 77 });
    const read = await readObserved(ENV, ISSUE, DEFAULT_NAMING, g.fetch);
    expect(read).toMatchObject({ outcome: "not-found", calls: 1, observed: null });
  });

  /** Issue の答えの repository_url を from に、リポジトリの今の名前を now にする（文字でなければ、その status で失敗） */
  async function readFrom(from: string, now: string | number) {
    const g = passedPull();
    const seen: string[] = [];
    const fetcher = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const path = new URL(String(input)).pathname;
      seen.push(path);
      if (path === `/repos/${FAKE_REPOSITORY}`)
        return typeof now === "string"
          ? Response.json({ full_name: now })
          : Response.json({}, { status: now });
      const answer = await g.fetch(input, init);
      if (!isIssue(path)) return answer;
      const repository_url = `https://api.github.com/repos/${from}`;
      return Response.json({ ...(await answer.json<object>()), repository_url });
    };
    return { read: await readObserved(ENV, ISSUE, DEFAULT_NAMING, fetcher), seen };
  }
  const RENAMED = "owner/renamed";

  it("移った先で同じ番号になった Issue も、PR を読まずに not-found", async () => {
    const { read } = await readFrom("owner/elsewhere", FAKE_REPOSITORY);
    expect(read).toMatchObject({ outcome: "not-found", calls: 2, observed: null });
  });

  it.each([
    ["設定と同じ（大文字と小文字の違いは見ない）", "Owner/Repo", 500, 0],
    ["改名した後の名前", RENAMED, RENAMED, 1],
  ])("リポジトリが%sなら、そのまま読む", async (_name, from, now, asked) => {
    const { read, seen } = await readFrom(from, now);
    expect(read).toMatchObject({ outcome: "ok", calls: 8 + asked });
    expect(seen.filter((path) => path === `/repos/${FAKE_REPOSITORY}`)).toHaveLength(asked);
  });

  it("リポジトリの今の名前を読めなければ、消えたと見ずに failed", async () => {
    const { read } = await readFrom(RENAMED, 404);
    expect(read).toMatchObject({ outcome: "failed", calls: 2, observed: null });
  });

  it.each([
    ["PR の一覧", (p: string) => p.endsWith("/pulls")],
    ["チェック", (p: string) => p.endsWith("/check-runs")],
    ["比べる答え", (p: string) => p.includes("/compare/")],
  ])("Issue を読めた後の%sの 404 は、Issue が消えたと見ずに failed", async (_name, hit) => {
    const g = passedPull();
    const gone = () => Promise.resolve(Response.json({}, { status: 404 }));
    const read = await readObserved(ENV, ISSUE, DEFAULT_NAMING, answering(g, hit, gone));
    expect(read).toMatchObject({ outcome: "failed", observed: null });
    expect(read.detail).toContain("404");
  });

  it.each([
    ["届かない", new TypeError("network down"), "TypeError: network down"],
    ["時間切れ", new DOMException("timed out", "AbortError"), "AbortError: timed out"],
  ])("%s ときは failed で、元の誤りを文に入れる", async (_name, error, shown) => {
    const g = passedPull();
    const read = await readObserved(
      ENV,
      ISSUE,
      DEFAULT_NAMING,
      answering(g, isIssue, () => Promise.reject(error)),
    );
    expect(read).toMatchObject({
      outcome: "failed",
      detail: `GitHub の API に届きません: ${shown}`,
      calls: 1,
    });
  });

  it("Issue の番号が PR なら not-found", async () => {
    const g = new FakeGithub();
    const pullIssue = () =>
      Promise.resolve(
        Response.json({
          number: ISSUE,
          state: "open",
          labels: [],
          assignees: [],
          pull_request: {},
        }),
      );
    const read = await readObserved(ENV, ISSUE, DEFAULT_NAMING, answering(g, isIssue, pullIssue));
    expect(read).toEqual({
      outcome: "not-found",
      detail: "Issue ではありません",
      calls: 2,
      observed: null,
    });
  });
});

describe("書き手の権限を聞く（fetchWriter）", () => {
  const isPermission = (p: string) => p.endsWith("/permission");

  it("読みのトークンかリポジトリの名前が無ければ、GitHub を呼ばずに null", async () => {
    const g = new FakeGithub();
    for (const env of UNSET)
      expect(await fetchWriter(env, "someone", g.fetch, { timeoutMs: 1000 })).toBeNull();
    expect(g.calls).toEqual([]);
  });

  it.each([
    [
      "答えが 2xx でない",
      () => Promise.resolve(Response.json({ message: "x" }, { status: 404 })),
      404,
    ],
    ["届かない", () => Promise.reject(new TypeError("network down")), "TypeError: network down"],
    [
      "時間切れ",
      () => Promise.reject(new DOMException("timed out", "AbortError")),
      "AbortError: timed out",
    ],
  ])("%s ときは null で、status か元の誤りだけを出す", async (_name, answer, shown) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const g = new FakeGithub();
    expect(
      await fetchWriter(ENV, "someone", answering(g, isPermission, answer), { timeoutMs: 1000 }),
    ).toBeNull();
    expect(warn).toHaveBeenCalledOnce();
    const logged = warn.mock.calls[0]?.[1];
    expect(typeof logged === "number" ? logged : String(logged)).toBe(shown);
  });
});

describe("読みのトークンの枠の残りを渡す（onRateLimit）", () => {
  const RATE = { limit: 5000, remaining: 41, resetAt: 1_798_398_000_000 };
  const headers = {
    "x-ratelimit-limit": "5000",
    "x-ratelimit-remaining": "0",
    "x-ratelimit-reset": String(RATE.resetAt / 1000),
  };

  it("読みの答えごとに、App の出所を添えて渡し、App のトークンを作る呼び出し（別の枠）の残りは渡さない", async () => {
    forgetReadTokens();
    const g = passedPull();
    g.rateLimit = RATE;
    const isMint = (p: string) => p.endsWith("/installation") || p.endsWith("/access_tokens");
    let minted = 0;
    const fetcher = async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await g.fetch(input, init);
      if (!isMint(new URL(String(input)).pathname)) return response;
      minted++;
      const spent = { ...Object.fromEntries(response.headers), ...headers };
      return new Response(response.body, { status: response.status, headers: spent });
    };
    const env = { ...ENV, GITHUB_APP_ID: "1", GITHUB_APP_PRIVATE_KEY: await testAppPem() };
    const seen: [RateLimit, TokenSource][] = [];
    const read = await readObserved(env, ISSUE, DEFAULT_NAMING, fetcher, {
      onRateLimit: (...rate) => seen.push(rate),
    });
    forgetReadTokens();
    expect(read.outcome).toBe("ok");
    expect(minted).toBe(2);
    expect(seen).toEqual(Array.from({ length: read.calls }, () => [RATE, "app"]));
  });

  it("書き手の権限の問い合わせは、断られた答えの残りも、個人のトークンの出所を添えて渡す", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const seen: [RateLimit, TokenSource][] = [];
    const refused = () => Promise.resolve(Response.json({}, { status: 403, headers }));
    const writer = await fetchWriter(ENV, "someone", refused, {
      timeoutMs: 1000,
      onRateLimit: (...rate) => seen.push(rate),
    });
    expect(writer).toBeNull();
    expect(seen).toEqual([[{ ...RATE, remaining: 0 }, "personal"]]);
  });
});
