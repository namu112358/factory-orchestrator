/**
 * 管理画面から認めた分ける頼み（via: "console"）を、キューの受け手・偽の GitHub まで通す。頼みは、受け口の代わりに直に積む。
 * 値はすべて作り物
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { approvalComment } from "../../src/flow/core/split.ts";
import { Factory } from "./support/factory.ts";
import { HOUR } from "./support/inputs.ts";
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
