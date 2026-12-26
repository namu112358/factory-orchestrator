/**
 * オーケストレーターの見直しの読み（readObserved）と書き手の権限（fetchWriter）が、GitHub に届かない・誤りを返すときに何を返すか。
 * Issue・PR・トークンはどれも作り物。
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { MERGE_QUEUE_CHECK, MERGE_QUEUE_LEFT_TITLES } from "../../src/flow/core/rules.ts";
import { readObserved } from "../../src/github/observe.ts";
import { fetchWriter } from "../../src/github/writer.ts";
import { DEFAULT_NAMING } from "../../src/repository/core/naming.ts";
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
    done("pullfrog-approval", "pullfrog"),
    {
      ...done(MERGE_QUEUE_CHECK, "mergify"),
      conclusion: "neutral",
      output: { title: MERGE_QUEUE_LEFT_TITLES[0] ?? null },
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
  it("通った・列から外れた PR は、7 回読んで今の姿を返す", async () => {
    const g = passedPull();
    const read = await readObserved(ENV, ISSUE, DEFAULT_NAMING, g.fetch);
    expect(read).toMatchObject({ outcome: "ok", detail: null, calls: 7 });
    expect(read.observed?.pull).toMatchObject({ number: PULL, queueLeft: true });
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

describe("オーケストレーターの見直しの読みの誤りの種類", () => {
  it.each([
    [404, {}, "not-found"],
    [429, {}, "rate-limited"],
    [403, { "x-ratelimit-remaining": "0" }, "rate-limited"],
    [403, { "x-ratelimit-remaining": "12" }, "failed"],
  ] as const)("Issue が %d（%o）なら %s", async (status, headers, outcome) => {
    const g = passedPull();
    const answer = () => Promise.resolve(Response.json({ message: "x" }, { status, headers }));
    const read = await readObserved(ENV, ISSUE, DEFAULT_NAMING, answering(g, isIssue, answer));
    expect(read).toMatchObject({ outcome, calls: 1, observed: null });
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
    for (const env of UNSET) expect(await fetchWriter(env, "someone", g.fetch, 1000)).toBe(null);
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
    expect(await fetchWriter(ENV, "someone", answering(g, isPermission, answer), 1000)).toBe(null);
    expect(warn).toHaveBeenCalledOnce();
    const logged = warn.mock.calls[0]?.[1];
    expect(typeof logged === "number" ? logged : String(logged)).toBe(shown);
  });
});
