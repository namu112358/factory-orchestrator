/**
 * 分割の案を認める頼み。管理画面の API（src/console/split-approvals-api.ts）から、本体の Worker の受け口・キューの受け手・
 * 偽の GitHub まで通す。値はすべて作り物
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { handleSplitApproval } from "../../src/dispatch/split-approval.ts";
import { approvalComment } from "../../src/flow/core/split.ts";
import { publishIssues } from "../../src/telemetry/issue-snapshot.ts";
import { call, cleanConsole, prepareConsole, signIn } from "./support/console.ts";
import { Factory } from "./support/factory.ts";
import { FAKE_REPOSITORY } from "./support/fake-github.ts";
import { HOUR, MIN } from "./support/inputs.ts";
import { label } from "./support/plan-flow.ts";
import { clearRecords, rows } from "./support/records.ts";

const ISSUE = 9881;
const SPLITS = "/api/accounts/owner/splits";
const work = { goal: "使えるようにする", tasks: ["足す"], acceptance: ["テストが通る"] };
const size = { risk: "risk:moderate", effort: "effort:medium" };
const child = (key: string, after: string[]) => ({
  key,
  title: `${key} を足す`,
  ...work,
  ...size,
  after,
});
const PLAN = {
  children: [child("store", []), child("api", ["store"])],
  covers: [{ criterion: "登録できる", by: ["store", "api"] }],
};

let f: Factory;
let plan: string;

beforeAll(prepareConsole);
/** 整えの回が案を出して、答え待ちになっている */
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  await clearRecords();
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO repositories (repository, mode, settings, updated_at) VALUES (?, 'live', '{}', 0), ('owner/hidden', 'live', '{}', 0)",
    ).bind(FAKE_REPOSITORY),
    env.DB.prepare(
      `INSERT INTO worker_status (account, facts, checked_at) VALUES ('owner', '{"url":"https://worker.example"}', 0)`,
    ),
  ]);
  f = await Factory.create("live");
  f.github.permissions.set("boss", "write");
  await label(f, ISSUE, ["priority:p2", "next:refine"]);
  await f.settle();
  const { token = "" } = await f.claim(ISSUE, 1);
  expect(await f.done(ISSUE, 1, "blocked", token, { split: PLAN })).toBe(200);
  await f.settle();
  plan = (await rows<{ plan_id: string }>("SELECT plan_id FROM issue_splits"))[0]?.plan_id ?? "";
});
afterEach(async () => {
  vi.useRealTimers();
  await cleanConsole();
  await env.DB.exec("DELETE FROM repositories WHERE repository LIKE 'owner/%'");
  await env.DB.exec("DELETE FROM issue_snapshots");
});

type Press = { code?: string; vars?: object; down?: boolean; body?: object };
/** 画面のボタンを押す。本体の Worker への要求は、そのまま受け口に渡す */
async function press({ code = "code-writer", vars = {}, down = false, body = {} }: Press = {}) {
  const who = await signIn(code, undefined, { now: f.now });
  const worker = ((input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    expect(request.url).toBe(`https://worker.example/r/${FAKE_REPOSITORY}/split`);
    if (down) return Promise.reject(new Error("届かない（試験）"));
    const using = { ...f.workerEnv(), ...vars };
    return handleSplitApproval(request, using, { fetch: f.github.fetch, now: () => f.now });
  }) as typeof fetch;
  const asked = { repository: FAKE_REPOSITORY, issue: ISSUE, plan, ...body };
  const response = await call(SPLITS, {
    ...who,
    method: "POST",
    now: f.now,
    fetch: worker,
    body: asked,
  });
  return { status: response.status, body: await response.json<Record<string, unknown>>() };
}
const records = () =>
  (f.github.comments.get(ISSUE) ?? []).filter((c) => c.includes("routines-metrics:split-approved"));

async function retried(): Promise<void> {
  await f.settle();
  await f.advance(HOUR);
  await f.settle();
}

describe("認める", () => {
  it("/split のコメントと同じ子・親・前提ができ、子の担当者と記録は、ログインした人になる", async () => {
    expect(await press({ body: { login: "someone" } })).toEqual({
      status: 200,
      body: { stage: "building" },
    });
    await f.settle();
    const made = f.github.created.map(({ number }) => number);
    expect(made).toHaveLength(2);
    expect(made.map((n) => [f.github.parents.get(n), f.github.assigneesOf(n)])).toEqual([
      [ISSUE, ["boss"]],
      [ISSUE, ["boss"]],
    ]);
    expect(f.github.dependencies.get(made[1] ?? 0), "api は store の後").toHaveLength(1);
    expect(records()).toEqual([approvalComment(ISSUE, plan, "boss")]);
    expect(await rows("SELECT issue, plan_id, login, result FROM split_approvals")).toEqual([
      { issue: ISSUE, plan_id: plan, login: "boss", result: "requested" },
    ]);
  });

  it("続けて 2 回押しても子は 1 組で、分け終えた案を押すと誤りにせず finished を返す", async () => {
    await press();
    expect((await press()).body).toEqual({ stage: "building" });
    await retried();
    expect(await press()).toEqual({ status: 200, body: { stage: "finished" } });
    await retried();
    expect([f.github.created.length, records().length]).toEqual([2, 1]);
  });

  it("途中で止まった案を押すと、続きから作る", async () => {
    await rows("UPDATE issue_splits SET approved_by = 'boss', approved_at = ?", f.now);
    expect((await press()).body).toEqual({ stage: "building" });
    await f.settle();
    expect(f.github.created).toHaveLength(2);
  });
});

describe("断る", () => {
  const refused: [string, number, RegExp, () => Press][] = [
    ["古い案", 409, /案が変わりました/u, () => ({ body: { plan: "f".repeat(12) } })],
    ["権限が無い", 403, /権限が GitHub に無い/u, () => ({ code: "code-viewer" })],
    ["live でない", 409, /「running」でない/u, () => ({ vars: { DIRECTOR_MODE: "paused" } })],
    ["届かない", 502, /認められませんでした/u, () => ({ down: true })],
    [
      "権限を聞けない",
      502,
      /確かめられませんでした/u,
      () => {
        f.github.permissionFailures.set("boss", 502);
        return {};
      },
    ],
  ];
  it.each(refused)("%s なら、理由を返して何も作らない", async (_name, status, error, given) => {
    const answer = await press(given());
    f.github.permissionFailures.clear();
    expect(answer).toEqual({ status, body: { error: expect.stringMatching(error) as string } });
    await retried();
    expect([f.github.created, records()]).toEqual([[], []]);
  });

  it("見られないリポジトリは、台帳に無いリポジトリと同じ答えで、頼みを置かない", async () => {
    await rows(
      "INSERT INTO issue_splits (repository, issue, plan_id, run, plan, comment_id, proposed_at) SELECT 'owner/hidden', issue, plan_id, run, plan, comment_id, proposed_at FROM issue_splits",
    );
    const hidden = await press({ body: { repository: "owner/hidden" } });
    expect(hidden.status).toBe(400);
    expect(hidden).toEqual(await press({ body: { repository: "owner/unknown" } }));
    for (const body of [{ plan: "main" }, { issue: 0 }, { repository: 1 }])
      expect((await press({ body })).status).toBe(400);
    expect(await rows("SELECT 1 FROM split_approvals")).toEqual([]);
  });
});

/** 本体の Worker が毎時置く控え。labels が null なら、閉じていて一覧に無い */
const publish = (labels: string[] | null) =>
  publishIssues(f.workerEnv(), {
    issueMeta: labels === null ? [] : [{ issue: ISSUE, title: "大きい仕事", people: ["boss"] }],
    issueLabels: labels === null ? [] : [{ issue: ISSUE, labels }],
  });

type Listed = { repositories: { repository: string; splits: Record<string, unknown>[] }[] };
async function list(code = "code-writer"): Promise<Listed> {
  const response = await call(SPLITS, {
    ...(await signIn(code, undefined, { now: f.now })),
    now: f.now,
  });
  expect(response.status).toBe(200);
  return response.json<Listed>();
}
const stages = async () =>
  (await list()).repositories.flatMap(({ splits }) => splits.map(({ stage }) => stage));

describe("一覧", () => {
  it("待っている案の中身・案の番号・今の段階を返し、見られないリポジトリの案は出さない", async () => {
    await rows(
      "INSERT INTO issue_splits (repository, issue, plan_id, run, plan, comment_id, proposed_at) SELECT 'owner/hidden', issue, plan_id, run, plan, comment_id, proposed_at FROM issue_splits",
    );
    const split = { issue: ISSUE, title: null, plan, stage: "waiting", ...PLAN, rest: null };
    const proposed_at = expect.any(Number) as number;
    expect(await list()).toEqual({
      repositories: [{ repository: FAKE_REPOSITORY, splits: [{ ...split, proposed_at }] }],
    });
    await f.advance(MIN);
    await publish(f.github.labelsOf(ISSUE));
    const { repositories } = await list();
    expect(repositories[0]?.splits).toMatchObject([{ title: "大きい仕事", stage: "waiting" }]);
  });

  it("残す仕事があれば返し、読めない案は、ほかの案を残して外す", async () => {
    const rest = { ...PLAN, rest: work };
    await rows("UPDATE issue_splits SET plan = ?", JSON.stringify(rest));
    await rows(
      "INSERT INTO issue_splits (repository, issue, plan_id, run, plan, comment_id, proposed_at) SELECT repository, issue + 1, plan_id, run, '{}', comment_id, proposed_at FROM issue_splits",
    );
    expect((await list()).repositories[0]?.splits).toMatchObject([{ issue: ISSUE, rest: work }]);
  });

  it("Issue ごとにいちばん新しい案だけを出し、それがまだコメントになっていなければ何も出さない", async () => {
    const copy = (id: string, run: number, commentId: number | null) =>
      rows(
        `INSERT INTO issue_splits (repository, issue, plan_id, run, plan, comment_id, proposed_at)
         SELECT repository, issue, ?, ?, plan, ?, proposed_at FROM issue_splits WHERE plan_id = ?`,
        id,
        run,
        commentId,
        plan,
      );
    await copy("b".repeat(12), 2, 5);
    const ids = async () => (await list()).repositories[0]?.splits.map((s) => s["plan"]);
    expect(await ids()).toEqual(["b".repeat(12)]);
    await copy("c".repeat(12), 3, null);
    expect(await ids()).toEqual([]);
  });

  it("認めると作っている途中になり、分け終えると消える", async () => {
    await press();
    expect(await stages()).toEqual(["building"]);
    await f.settle();
    expect(f.github.created).toHaveLength(2);
    expect(await stages()).toEqual([]);
  });

  it("断られた頼みでは段階が変わらず、途中で止まった案は stopped と出す", async () => {
    await press({ code: "code-viewer" });
    expect(await stages()).toEqual(["waiting"]);
    await rows("UPDATE issue_splits SET approved_by = 'boss', approved_at = ?", f.now);
    expect(await stages()).toEqual(["stopped"]);
    await rows("UPDATE issue_splits SET lease_until = ?", f.now + 1);
    expect(await stages()).toEqual(["building"]);
  });

  it("直しを頼まれて作り直している案は、控えを待たずに外し、閉じた Issue の案も外す", async () => {
    await f.advance(MIN);
    await publish(f.github.labelsOf(ISSUE));
    expect(await stages()).toEqual(["waiting"]);
    await f.advance(MIN);
    const labels = ["priority:p2", "next:refine"];
    await label(f, ISSUE, labels);
    await f.settle();
    expect(await f.planOf(ISSUE)).toMatchObject({ phase: "refine-wait" });
    expect(await stages()).toEqual([]);
    await rows("DELETE FROM plan_shadow");
    expect(await stages()).toEqual(["waiting"]);
    await publish(null);
    expect(await stages()).toEqual([]);
  });

  it("承認を待たずに分ける案は、自動で分かれないまま 5 分を過ぎてから出す", async () => {
    await rows("UPDATE issue_splits SET approved_by = '(auto)', proposed_at = ?", f.now - 5 * MIN);
    expect(await stages()).toEqual([]);
    await rows("UPDATE issue_splits SET proposed_at = proposed_at - 1");
    expect(await stages()).toEqual(["waiting"]);
  });
});
