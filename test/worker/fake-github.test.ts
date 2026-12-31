/**
 * 偽の GitHub（FakeGithub）が、口ごとに何を返すか。ほかの Worker のテストは間接に通すだけなので、ここで直接確かめる。
 * Issue・PR・コメントはどれも作り物。
 */
import { describe, expect, it } from "vitest";

import {
  FAKE_ID_BASE,
  FAKE_INSTALLATION_ID,
  FAKE_INSTALLATION_TOKEN,
  FAKE_REPOSITORY,
  FakeGithub,
  type FakePull,
} from "./support/fake-github.ts";

const API = "https://api.github.com";
const REPO = `/repos/${FAKE_REPOSITORY}`;
const NOT_FOUND = { status: 404, body: { message: "Not Found" } };
const EMPTY_NOT_FOUND = { status: 404, body: null };
const BOT = "n-factory-orchestrator[bot]";
const SHA = "a".repeat(40);

type Answer = { status: number; body: unknown };

function send(g: FakeGithub, method: string, path: string, body?: unknown): Promise<Response> {
  return g.fetch(`${API}${path}`, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

/** 答えの status と本文（空なら null） */
async function call(g: FakeGithub, method: string, path: string, body?: unknown): Promise<Answer> {
  const response = await send(g, method, path, body);
  const text = await response.text();
  return { status: response.status, body: text === "" ? null : JSON.parse(text) };
}

const get = (g: FakeGithub, path: string): Promise<Answer> => call(g, "GET", path);

function pull(over: Partial<FakePull> = {}): FakePull {
  return {
    number: 141,
    ref: "claude/issue-41",
    sha: SHA,
    state: "open",
    draft: true,
    mergedAt: null,
    ...over,
  };
}

function withPull(over: Partial<FakePull> = {}): FakeGithub {
  const g = new FakeGithub({ 41: [] });
  g.pulls.push(pull(over));
  return g;
}

const numbers = (answer: Answer): number[] =>
  (answer.body as { number: number }[]).map((i) => i.number);

describe("fetch の順", () => {
  it("失敗させた呼び出しも、道・問い・authorization を記録する", async () => {
    const g = new FakeGithub({ 1: ["a b"] });
    g.failNext = { count: 1, status: 502 };
    const response = await g.fetch(`${API}${REPO}/issues/1/labels/a%20b?x=1`, {
      method: "DELETE",
      headers: { authorization: "Bearer t" },
    });
    const path = `${REPO}/issues/1/labels/a b`;
    expect(response.status).toBe(502);
    expect(g.calls).toEqual([{ method: "DELETE", path }]);
    expect(g.queries).toEqual([{ path, query: "?x=1" }]);
    expect(g.authorizations).toEqual([{ method: "DELETE", path, authorization: "Bearer t" }]);
    expect(g.labelsOf(1)).toEqual(["a b"]);
  });

  it("hangNext は failNext より先に効き、取り消すまで答えない", async () => {
    const g = new FakeGithub();
    g.hangNext = 1;
    g.failNext = { count: 1, status: 503 };
    const abort = new AbortController();
    const hanging = g.fetch(`${API}${REPO}`, { signal: abort.signal });
    const rejected = expect(hanging).rejects.toThrow("stop");
    await Promise.resolve();
    expect(g.failNext.count).toBe(1);
    abort.abort(new Error("stop"));
    await rejected;
    expect((await get(g, REPO)).status).toBe(503);
    expect((await get(g, REPO)).status).toBe(200);
  });

  it("failNext は /git/ の口より先に効き、/git/ は GET でも頭を替える口が答える", async () => {
    const g = withPull();
    g.failNext = { count: 1, status: 500 };
    const path = `${REPO}/git/commits/${SHA}`;
    expect((await get(g, path)).status).toBe(500);
    expect(await get(g, path)).toEqual({
      status: 200,
      body: { sha: SHA, tree: { sha: `tree-${SHA}` } },
    });
  });
});

describe("どの口にも合わない", () => {
  it("読む口は message 付きの 404、書く口は本文なしの 404", async () => {
    const g = withPull();
    expect(await get(g, `${REPO}/nowhere`)).toEqual(NOT_FOUND);
    expect(await get(g, "/nowhere")).toEqual(NOT_FOUND);
    expect(await call(g, "POST", `${REPO}/nowhere`, {})).toEqual(EMPTY_NOT_FOUND);
  });

  it.each([
    ["PUT", "/graphql"],
    ["PATCH", `/app/installations/${FAKE_INSTALLATION_ID}/access_tokens`],
    ["PUT", `${REPO}/issues`],
    ["POST", `${REPO}/issues/41`],
    ["DELETE", `${REPO}/issues/41/comments`],
    ["PATCH", `${REPO}/issues/41/sub_issues`],
    ["DELETE", `${REPO}/pulls/141/requested_reviewers`],
    ["POST", `${REPO}/pulls/141/update-branch`],
  ])("口は合ってもメソッドが違う %s %s は、本文なしの 404", async (method, path) => {
    expect(await call(withPull(), method, path, {})).toEqual(EMPTY_NOT_FOUND);
  });
});

describe("書く口", () => {
  it("App のトークンを作る", async () => {
    const path = `/app/installations/${FAKE_INSTALLATION_ID}/access_tokens`;
    expect(await call(new FakeGithub(), "POST", path)).toMatchObject({
      status: 201,
      body: { token: FAKE_INSTALLATION_TOKEN },
    });
  });

  it("graphql で draft を外す", async () => {
    const g = withPull();
    const query = "mutation { markPullRequestReadyForReview }";
    const answer = await call(g, "POST", "/graphql", { query, variables: { id: "PR_141" } });
    expect(answer.status).toBe(200);
    expect(g.pulls[0]?.draft).toBe(false);
  });

  it("Issue を作る", async () => {
    const g = new FakeGithub();
    const asked = { title: "題", body: "本文", labels: ["b", "a"] };
    expect(await call(g, "POST", `${REPO}/issues`, asked)).toMatchObject({
      status: 201,
      body: { number: 9001, state: "open", body: "本文", user: { login: BOT, type: "Bot" } },
    });
    expect(g.created).toEqual([{ number: 9001, ...asked }]);
  });

  it("コメントは何番めかを id にし、body が無ければ空の文にする", async () => {
    const g = new FakeGithub();
    const path = `${REPO}/issues/5/comments`;
    const made = (id: number) => ({ status: 201, body: { id, user: { login: BOT } } });
    expect(await call(g, "POST", path, { body: "1 つめ" })).toEqual(made(1));
    expect(await call(g, "POST", path, {})).toEqual(made(2));
    expect(g.comments.get(5)).toEqual(["1 つめ", ""]);
  });

  it("担当者は DELETE なら外し、ほかのメソッドなら足す", async () => {
    const g = new FakeGithub({ 5: [] });
    const path = `${REPO}/issues/5/assignees`;
    const assignees = ["someone"];
    expect(await call(g, "POST", path, { assignees })).toEqual({
      status: 201,
      body: { assignees: [{ login: "someone" }] },
    });
    expect((await call(g, "DELETE", path, { assignees })).status).toBe(200);
    expect(g.issueAssignees.get(5)).toEqual([]);
    expect((await call(g, "PUT", path, { assignees })).status).toBe(201);
    expect(g.issueAssignees.get(5)).toEqual(assignees);
  });

  it("レビューを頼む", async () => {
    const g = withPull();
    const path = `${REPO}/pulls/141/requested_reviewers`;
    expect((await call(g, "POST", path, { reviewers: ["someone"] })).status).toBe(201);
    expect((await call(g, "POST", path, { reviewers: [BOT] })).status).toBe(422);
    expect(g.pulls[0]?.requested).toEqual(["someone"]);
  });

  it("親と前提は別々に結び、もう結んであれば 422", async () => {
    const g = new FakeGithub({ 1: [], 2: [], 3: [] });
    const parent = `${REPO}/issues/1/sub_issues`;
    const blocked = `${REPO}/issues/1/dependencies/blocked_by`;
    expect((await call(g, "POST", parent, { sub_issue_id: FAKE_ID_BASE + 2 })).status).toBe(201);
    expect((await call(g, "POST", blocked, { issue_id: FAKE_ID_BASE + 3 })).status).toBe(201);
    expect((await call(g, "POST", parent, { sub_issue_id: FAKE_ID_BASE + 2 })).status).toBe(422);
    expect([...g.parents]).toEqual([[2, 1]]);
    expect([...g.dependencies]).toEqual([[1, [3]]]);
    expect(numbers(await get(g, parent))).toEqual([2]);
    expect(numbers(await get(g, blocked))).toEqual([3]);
  });
});

describe("Issue への PATCH", () => {
  const path = `${REPO}/issues/5`;

  it("知らない番号は、本文を読まずに 404", async () => {
    const g = new FakeGithub();
    const response = await g.fetch(`${API}${path}`, { method: "PATCH", body: "JSON でない" });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual(NOT_FOUND.body);
    expect(g.labels.has(5)).toBe(false);
  });

  it("閉じる・開ける・本文を替える", async () => {
    const g = new FakeGithub({ 5: [] });
    expect(
      await call(g, "PATCH", path, { state: "closed", state_reason: "not_planned" }),
    ).toMatchObject({ status: 200, body: { state: "closed", state_reason: "not_planned" } });
    expect(g.bodies.has(5)).toBe(false);
    expect(await call(g, "PATCH", path, { state: "open", body: "" })).toMatchObject({
      status: 200,
      body: { state: "open", body: "" },
    });
  });
});

describe("ラベルの口", () => {
  const path = `${REPO}/issues/5/labels`;

  it("足すと今の一覧を返し、本当に変わったものだけを echoes に積む", async () => {
    const g = new FakeGithub({ 5: ["b"] });
    expect(await call(g, "POST", path, { labels: ["b", "a"] })).toEqual({
      status: 200,
      body: [{ name: "b" }, { name: "a" }],
    });
    expect(g.echoes).toMatchObject([
      { issue: 5, label: "a", action: "labeled", labels: ["a", "b"] },
    ]);
  });

  it("外すと残りを返し、付いていなければ 404", async () => {
    const g = new FakeGithub({ 5: ["a b", "c"] });
    const one = `${path}/a%20b`;
    expect(await call(g, "DELETE", one)).toEqual({ status: 200, body: [{ name: "c" }] });
    expect(await call(g, "DELETE", one)).toEqual({
      status: 404,
      body: { message: "Label does not exist" },
    });
    expect(g.echoes).toMatchObject([{ label: "a b", action: "unlabeled", labels: ["c"] }]);
  });

  it.each([
    ["PUT", path],
    ["DELETE", path],
    ["POST", `${path}/a`],
  ])("合うメソッドの無い %s %s は 405 で、知らない番号でも空の Set が入る", async (method, to) => {
    const g = new FakeGithub();
    expect(await call(g, method, to, { labels: ["a"] })).toEqual({ status: 405, body: null });
    expect(g.labels.get(5)).toEqual(new Set());
  });
});

describe("Issue を読む口", () => {
  it("一覧は、番号の大きい順に、開閉とラベルで絞り、ページに分ける", async () => {
    const g = new FakeGithub({ 1: ["a", "b"], 2: ["a"], 3: ["a", "b"], 4: [] });
    g.close(3);
    const list = async (query: string) => numbers(await get(g, `${REPO}/issues${query}`));
    expect(await list("")).toEqual([4, 2, 1]);
    expect(await list("?state=closed")).toEqual([3]);
    expect(await list("?state=all&labels=a,b")).toEqual([3, 1]);
    expect(await list("?state=all&per_page=3&page=2")).toEqual([1]);
  });

  it("1 件と、そのラベル（知らない番号は、1 件なら 404、ラベルなら空）", async () => {
    const g = new FakeGithub({ 1: ["b", "a"] });
    const labels = [{ name: "a" }, { name: "b" }];
    expect(await get(g, `${REPO}/issues/1`)).toMatchObject({
      status: 200,
      body: { id: FAKE_ID_BASE + 1, number: 1, labels },
    });
    expect(await get(g, `${REPO}/issues/1/labels`)).toEqual({ status: 200, body: labels });
    expect(await get(g, `${REPO}/issues/9`)).toEqual(NOT_FOUND);
    expect(await get(g, `${REPO}/issues/9/labels`)).toEqual({ status: 200, body: [] });
  });

  it.each([
    ["置かない", undefined, { login: "owner-person", type: "User" }, "OWNER"],
    [
      "すべて置いた",
      { login: BOT, type: "Bot", association: "NONE" },
      { login: BOT, type: "Bot" },
      "NONE",
    ],
    [
      "type を置かない",
      { login: "stranger", association: "MEMBER" },
      { login: "stranger", type: "User" },
      "MEMBER",
    ],
  ])("作者: %s", async (_, author, user, association) => {
    const g = new FakeGithub({ 1: [] });
    if (author) g.authors.set(1, author);
    const { body } = await get(g, `${REPO}/issues/1`);
    expect(body).toHaveProperty("user", user);
    expect(body).toHaveProperty("author_association", association);
  });

  it("1 つのコメントの issue_url は、置いたリポジトリか、呼ばれたリポジトリ", async () => {
    const g = new FakeGithub();
    g.issueComments.set(7, { issue: 1, body: "x" });
    g.issueComments.set(8, { issue: 1, body: "x", repository: "a/b" });
    const at = (id: number) => get(g, `/repos/other/place/issues/comments/${id}`);
    const found = (id: number, repository: string) => ({
      status: 200,
      body: { id, body: "x", issue_url: `${API}/repos/${repository}/issues/1` },
    });
    expect(await at(7)).toEqual(found(7, "other/place"));
    expect(await at(8)).toEqual(found(8, "a/b"));
    expect(await at(9)).toEqual(NOT_FOUND);
  });

  it("親・コメント・参照を、Issue の下の口で返す", async () => {
    const g = withPull({ body: "Closes #41" });
    g.parents.set(41, 1);
    g.addComment(41, "古い", 1000);
    g.addComment(41, "新しい", 5000);
    expect(await get(g, `${REPO}/issues/41/parent`)).toMatchObject({
      status: 200,
      body: { number: 1, sub_issues_summary: { total: 1, completed: 0 } },
    });
    const since = new Date(2000).toISOString();
    expect(await get(g, `${REPO}/issues/41/comments?since=${since}`)).toMatchObject({
      body: [{ id: 2, body: "新しい" }],
    });
    expect(await get(g, `${REPO}/issues/41/timeline`)).toMatchObject({
      body: [
        { event: "commented", id: 1 },
        { event: "commented", id: 2 },
        { event: "cross-referenced", source: { issue: { number: 141 } } },
      ],
    });
  });

  it("出来事は、次のページがあるときだけ Link を付ける", async () => {
    const g = new FakeGithub();
    g.events.set(1, [{ id: 1 }, { id: 2 }, { id: 3 }]);
    const path = `${REPO}/issues/1/events`;
    const first = await send(g, "GET", `${path}?per_page=2`);
    expect(await first.json()).toEqual([{ id: 1 }, { id: 2 }]);
    const next = `${API}${path}?per_page=2&page=2`;
    expect(first.headers.get("link")).toBe(`<${next}>; rel="next", <${next}>; rel="last"`);
    const last = await send(g, "GET", `${path}?per_page=2&page=2`);
    expect(await last.json()).toEqual([{ id: 3 }]);
    expect(last.headers.get("link")).toBeNull();
    expect(await get(g, `${REPO}/issues/9/events`)).toEqual({ status: 200, body: [] });
  });
});

describe("PR を読む口", () => {
  it("衝突しているかは、一覧に入れず、1 件にだけ入れる", async () => {
    const g = withPull({ mergeable: null, mergeableState: "unknown" });
    const list = await get(g, `${REPO}/pulls`);
    expect(list).toMatchObject({ status: 200, body: [{ number: 141, body: null }] });
    expect((list.body as object[])[0]).not.toHaveProperty("mergeable");
    expect(await get(g, `${REPO}/pulls/141`)).toMatchObject({
      status: 200,
      body: { number: 141, mergeable: null, mergeable_state: "unknown" },
    });
    expect(await get(g, `${REPO}/pulls/9`)).toEqual(NOT_FOUND);
  });

  it("レビュー・変更ファイル・チェック・遅れは、置いたものを返す", async () => {
    const g = withPull({ behindBy: 3 });
    const check = { name: "check", status: "completed", conclusion: "success" };
    g.reviews.set(141, [{ id: 1 }]);
    g.files.set(141, [{ filename: "a" }]);
    g.checks.set(SHA, [check]);
    expect((await get(g, `${REPO}/pulls/141/reviews`)).body).toEqual([{ id: 1 }]);
    expect((await get(g, `${REPO}/pulls/141/files`)).body).toEqual([{ filename: "a" }]);
    expect((await get(g, `${REPO}/commits/${SHA}/check-runs`)).body).toEqual({
      check_runs: [check],
    });
    expect((await get(g, `${REPO}/compare/main...${SHA}`)).body).toMatchObject({ behind_by: 3 });
  });
});

describe("リポジトリと App を読む口", () => {
  it("権限は、小文字のログイン名で引き、置いた失敗と時間切れを返す", async () => {
    const g = new FakeGithub();
    g.permissions.set("someone", "maintain");
    g.permissionFailures.set("failing", 500);
    g.permissionTimeouts.add("slow");
    const at = (login: string) => get(g, `${REPO}/collaborators/${login}/permission`);
    expect(await at("SomeOne")).toEqual({
      status: 200,
      body: { permission: "write", role_name: "maintain", user: null },
    });
    expect((await at("failing")).status).toBe(500);
    await expect(at("slow")).rejects.toThrow("timeout");
  });

  it("Webhook と配達は、置いた status で失敗する", async () => {
    const g = new FakeGithub();
    g.hooks.push({ id: 3, config: { url: "https://hook.invalid" } });
    g.deliveries.set(3, [{ id: 30, delivered_at: "2026-01-01T00:00:00Z", status_code: 200 }]);
    const deliveries = `${REPO}/hooks/3/deliveries`;
    expect((await get(g, `${REPO}/hooks`)).body).toEqual(g.hooks);
    expect((await get(g, deliveries)).body).toEqual(g.deliveries.get(3));
    expect((await get(g, `${REPO}/hooks/4/deliveries`)).body).toEqual([]);
    g.hooksStatus = 403;
    g.deliveriesStatus = 500;
    const failed = (status: number) => ({ status, body: { message: "failed" } });
    expect(await get(g, `${REPO}/hooks`)).toEqual(failed(403));
    expect(await get(g, deliveries)).toEqual(failed(500));
  });

  it("配達は、次のページがあるときだけ cursor の Link を付ける", async () => {
    const g = new FakeGithub();
    const one = { delivered_at: "2026-01-01T00:00:00Z", status_code: 200 };
    g.deliveries.set(3, [
      { id: 31, ...one },
      { id: 30, ...one },
    ]);
    const path = `${REPO}/hooks/3/deliveries?per_page=1`;
    const next = `${path}&cursor=1`;
    const first = await send(g, "GET", path);
    expect(first.headers.get("link")).toBe(`<${API}${next}>; rel="next"`);
    expect((await send(g, "GET", next)).headers.get("link")).toBeNull();
  });

  it("リポジトリとインストールと App の Webhook", async () => {
    const g = new FakeGithub();
    expect((await get(g, REPO)).body).toEqual({ id: 4242, full_name: FAKE_REPOSITORY });
    expect((await get(g, `${REPO}/installation`)).body).toMatchObject({ id: FAKE_INSTALLATION_ID });
    expect(await get(g, "/app/hook/config")).toEqual(NOT_FOUND);
    expect(await get(g, "/app/hook/deliveries")).toEqual({ status: 200, body: [] });
  });
});
