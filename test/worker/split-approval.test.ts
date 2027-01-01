/**
 * 管理画面から認めた分ける頼み（via: "console"）を、キューの受け手・偽の GitHub まで通す。頼みは、受け口（POST /split）の
 * 試験のほかでは、直に積む。
 * 値はすべて作り物
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { handleSplitApproval } from "../../src/dispatch/split-approval.ts";
import { approvalComment } from "../../src/flow/core/split.ts";
import { Factory } from "./support/factory.ts";
import { FAKE_REPOSITORY } from "./support/fake-github.ts";
import { HOUR, MIN } from "./support/inputs.ts";
import { failOnce, label } from "./support/plan-flow.ts";
import { clearRecords, rows } from "./support/records.ts";

const ISSUE = 9871;
const work = { goal: "使えるようにする", tasks: ["足す"], acceptance: ["テストが通る"] };
const size = { risk: "risk:moderate", effort: "effort:medium" };
const PLAN = {
  children: ["api", "store"].map((key) => ({ key, title: `${key} を足す`, ...work, ...size })),
  covers: [{ criterion: "登録できる", by: ["store", "api"] }],
};

let f: Factory;
let plan: string;

/** 整えの回が案を出して、答え待ちになっている */
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  await clearRecords();
  f = await Factory.create("live");
  f.github.permissions.set("boss", "admin");
  await label(f, ISSUE, ["priority:p2", "next:refine"]);
  await f.settle();
  const { token = "" } = await f.claim(ISSUE, 1);
  expect(await f.done(ISSUE, 1, "blocked", token, { split: PLAN })).toBe(200);
  await f.settle();
  plan = (await rows<{ plan_id: string }>("SELECT plan_id FROM issue_splits"))[0]?.plan_id ?? "";
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const request = (login = "boss") => ({ kind: "split-issue" as const, issue: ISSUE, plan, login });
const approve = (login?: string) =>
  f
    .workerEnv()
    .GITHUB_SYNC_QUEUE.sendBatch([{ body: { ...request(login), via: "console" as const } }]);
const records = () =>
  (f.github.comments.get(ISSUE) ?? []).filter((c) => c.includes("routines-metrics:split-approved"));

/** 受け直しが続く間、時計を進める */
async function retried(): Promise<void> {
  await f.settle();
  await f.advance(HOUR);
  await f.settle();
}

describe("管理画面から認めた頼み", () => {
  it("記録を先に書いてから子を作り、子の担当者は認めた人になる", async () => {
    await approve();
    await f.settle();
    expect(records()).toEqual([approvalComment(ISSUE, plan, "boss")]);
    expect(f.github.created).toHaveLength(2);
    for (const { number } of f.github.created)
      expect(f.github.assigneesOf(number)).toEqual(["boss"]);
    const written = f.github.writes.filter((w) => /\/issues(?:\/\d+\/comments)?$/u.test(w.path));
    expect(written.at(-3)?.path).toMatch(/\/comments$/u);
  });

  it("2 回届いても、コメントで認めた頼みと重なっても、子も記録も 1 組だけ", async () => {
    await approve();
    await approve();
    await f.workerEnv().GITHUB_SYNC_QUEUE.sendBatch([{ body: request() }]);
    await retried();
    await approve();
    await retried();
    expect(f.github.created).toHaveLength(2);
    expect(records()).toHaveLength(1);
  });

  it("書き込みの権限が無い人の頼みでは、子も記録も作らない", async () => {
    await approve("someone");
    await retried();
    expect([f.github.created, records()]).toEqual([[], []]);
  });

  it("コメントで認めた頼みでは、記録を書かない", async () => {
    await f.workerEnv().GITHUB_SYNC_QUEUE.sendBatch([{ body: request() }]);
    await f.settle();
    expect(f.github.created).toHaveLength(2);
    expect(records()).toEqual([]);
  });

  it("記録のコメントが届いても、リファインメントをもう一度始めない", async () => {
    const fired = f.fire.fired;
    const created_at = new Date(f.now).toISOString();
    const sender = { login: "boss", type: "User" };
    const body = approvalComment(ISSUE, plan, "boss");
    const labels = f.github.labelsOf(ISSUE).map((name) => ({ name }));
    await f.webhook({
      event: "issue_comment",
      payload: {
        action: "created",
        issue: { number: ISSUE, updated_at: created_at, user: sender, assignees: [], labels },
        comment: { id: 900_000, created_at, user: sender, author_association: "OWNER", body },
        sender,
      },
    });
    await retried();
    expect(f.fire.fired).toBe(fired);
    expect(f.github.labelsOf(ISSUE)).toContain("state:needs-answer");
  });
});

describe("記録のコメントの失敗", () => {
  it.each([true, false])(
    "書けないか答えを失ったら（書けた: %s）、子を作らずに受け直し、記録は 1 つだけ残る",
    async (reached) => {
      const failed = failOnce(f, {
        hits: (r) => r.method === "POST" && r.url.endsWith(`/issues/${ISSUE}/comments`),
        reached,
        after: () => undefined,
      });
      await approve();
      await f.settle();
      expect([failed(), f.github.created.length]).toEqual([true, 0]);
      await retried();
      expect(f.github.created).toHaveLength(2);
      expect(records()).toHaveLength(1);
      const at = f.github.comments.get(ISSUE)?.indexOf(records()[0] ?? "") ?? -1;
      expect(await rows("SELECT approved_by, approval_comment_id FROM issue_splits")).toEqual([
        { approved_by: "boss", approval_comment_id: at + 1 },
      ]);
    },
  );

  it("記録を書いて答えを失った後に、別の人が認め直しても、担当者は記録にある人になる", async () => {
    f.github.permissions.set("second", "write");
    failOnce(f, {
      hits: (r) => r.method === "POST" && r.url.endsWith(`/issues/${ISSUE}/comments`),
      reached: true,
      after: () => undefined,
    });
    await approve();
    await f.settle();
    await approve("second");
    await retried();
    expect(records()).toEqual([approvalComment(ISSUE, plan, "boss")]);
    expect(await rows("SELECT approved_by FROM issue_splits")).toEqual([{ approved_by: "boss" }]);
    expect(f.github.created).toHaveLength(2);
    for (const { number } of f.github.created)
      expect(f.github.assigneesOf(number)).toEqual(["boss"]);
  });

  it("手を取るまでの間に案が替わったら、記録も子も作らない", async () => {
    const real = f.github.fetch;
    let swapped = false;
    f.github.fetch = async (input, init) => {
      const answer = await real(input, init);
      if (!swapped && new Request(input, init).url.endsWith(`/issues/${ISSUE}/parent`)) {
        swapped = true;
        await rows(
          `INSERT INTO issue_splits (repository, issue, plan_id, run, plan, comment_id, proposed_at)
           SELECT repository, issue, 'ffffffffffff', 2, plan, comment_id, proposed_at FROM issue_splits`,
        );
      }
      return answer;
    };
    await approve();
    await retried();
    expect(swapped).toBe(true);
    expect([f.github.created, records()]).toEqual([[], []]);
    expect(f.github.comments.get(ISSUE)?.at(-1)).toContain("新しい案");
  });
});

describe("POST /split", () => {
  const ID = "7b0f1f0a-6c1d-4a53-9d0a-0a4b5c6d7e8f";
  const ASK = { id: ID };
  type Asked = { id?: string; repository?: string; plan?: string; login?: string; at?: number };
  const place = (o: Asked = {}) =>
    rows(
      "INSERT INTO split_approvals VALUES (?, ?, ?, ?, ?, 'queued', ?)",
      o.id ?? ID,
      o.repository ?? FAKE_REPOSITORY.toLowerCase(),
      ISSUE,
      o.plan ?? plan,
      o.login ?? "boss",
      o.at ?? f.now,
    );
  const knock = (body: object = ASK, vars: object = {}) =>
    handleSplitApproval(
      new Request("https://worker.example/split", { method: "POST", body: JSON.stringify(body) }),
      { ...f.workerEnv(), ...vars },
      { fetch: f.github.fetch, now: () => f.now },
    );
  const results = async () =>
    (await rows<{ result: string }>("SELECT result FROM split_approvals ORDER BY id")).map(
      (r) => r.result,
    );

  it("D1 の頼みのとおりに分け、認めた人を記録と子の担当者に残す。要求の中の Issue と名前は使わない", async () => {
    await place();
    const answer = await knock({ id: ID, issue: 1, plan: "f".repeat(12), login: "someone" });
    expect([answer.status, await answer.json()]).toEqual([200, { finished: true }]);
    expect(await results()).toEqual(["requested"]);
    await f.settle();
    expect(records()).toEqual([approvalComment(ISSUE, plan, "boss")]);
    expect(f.github.created).toHaveLength(2);
    for (const { number } of f.github.created) {
      expect(f.github.parents.get(number)).toBe(ISSUE);
      expect(f.github.assigneesOf(number)).toEqual(["boss"]);
    }
  });

  it("2 回押しても子は 1 組で、分け終えた案を押すと finished を返す", async () => {
    const [second, third] = [ID.replace("7b", "7c"), ID.replace("7b", "7d")];
    await place();
    await place({ id: second });
    await knock();
    await knock({ id: second });
    await retried();
    await place({ id: third });
    await knock({ id: third });
    await retried();
    expect(await results()).toEqual(["requested", "requested", "finished"]);
    expect([f.github.created.length, records().length]).toEqual([2, 1]);
  });

  it("同じ ID は 1 度だけ受ける", async () => {
    await place();
    expect((await knock()).status).toBe(200);
    expect((await knock()).status).toBe(404);
  });

  it("知らない・1 分を過ぎた・別のリポジトリの ID と、形の合わない本文を断り、何も作らない", async () => {
    expect((await knock()).status, "知らない").toBe(404);
    await place({ at: f.now - MIN });
    expect((await knock()).status, "古い").toBe(404);
    await rows("DELETE FROM split_approvals");
    await place({ repository: "acme/other" });
    expect((await knock()).status, "別のリポジトリ").toBe(404);
    expect((await knock({ id: "1" })).status).toBe(400);
    await retried();
    expect(await results()).toEqual(["queued"]);
    expect([f.github.created, records()]).toEqual([[], []]);
  });

  it.each([
    { result: "stale", asked: { plan: "f".repeat(12) } },
    { result: "no-permission", asked: { login: "someone" } },
    { result: "permission-unknown", asked: {}, unanswered: true },
    { result: "not-live", asked: {}, vars: { DIRECTOR_MODE: "shadow" } },
    { result: "not-live", asked: {}, vars: { DIRECTOR_MODE: "paused" } },
  ])("$result なら、理由を残して何も作らない", async ({ result, asked, unanswered, vars }) => {
    if (unanswered === true) f.github.permissionFailures.set("boss", 502);
    await place(asked);
    expect((await knock(ASK, vars)).status).toBe(200);
    f.github.permissionFailures.clear();
    await retried();
    expect(await results()).toEqual([result]);
    expect([f.github.created, records()]).toEqual([[], []]);
  });

  it("キューに積めなければ failed を残し、押し直すと分けられる", async () => {
    const broken = { sendBatch: () => Promise.reject(new Error("積めない（試験）")) };
    await place();
    await knock(ASK, { GITHUB_SYNC_QUEUE: broken });
    expect(await results()).toEqual(["failed"]);
    const again = ID.replace("7b", "7c");
    await place({ id: again });
    await knock({ id: again });
    await f.settle();
    expect(f.github.created).toHaveLength(2);
  });
});
