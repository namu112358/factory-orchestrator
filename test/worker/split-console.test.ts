/**
 * 分割の案を認める頼み。管理画面の API（src/console/split-approvals-api.ts）から、本体の Worker の受け口・キューの受け手・
 * 偽の GitHub まで通す。値はすべて作り物
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { handleSplitApproval } from "../../src/dispatch/split-approval.ts";
import { approvalComment } from "../../src/flow/core/split.ts";
import { call, cleanConsole, prepareConsole, signIn } from "./support/console.ts";
import { Factory } from "./support/factory.ts";
import { FAKE_REPOSITORY } from "./support/fake-github.ts";
import { HOUR } from "./support/inputs.ts";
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
