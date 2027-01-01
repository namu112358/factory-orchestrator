/**
 * 前提の Issue が閉じた出来事から、待っていた Issue を見直して起動するまで。受け口・写しのキュー・オーケストレーター・偽の GitHub
 * まで流し、毎時の突き合わせ（cron）は、確かめるとき以外は呼ばない
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { UNBLOCKED_DELAY_SECONDS } from "../../src/github/core/dependencies-event.ts";
import { Factory, type Mode } from "./support/factory.ts";
import { failOnce, fired, GO, implemented, label, poke, put, STOP } from "./support/plan-flow.ts";
import { clearRecords } from "./support/records.ts";

const BLOCKER = 9370;
const WAITING = 9371;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

type Setup = { mode?: Mode; open?: number; labels?: string[]; vars?: Record<string, string> };

/** BLOCKER を前提にして、開いている前提が open 件ある WAITING */
async function waiting({ mode = "live", open = 1, labels = GO, vars = {} }: Setup = {}) {
  const f = await Factory.create(mode);
  f.extraVars = vars;
  f.github.dependencies.set(WAITING, [BLOCKER]);
  f.github.blockedBy.set(WAITING, open);
  await label(f, WAITING, labels);
  await f.settle();
  expect(f.fire.fired).toBe(0);
  return f;
}

const closed = (issue = BLOCKER) => ({
  event: "issues",
  payload: {
    action: "closed",
    issue: { number: issue, state: "closed", labels: [], parent_issue_url: null },
    sender: { login: "someone" },
  },
});

/** 前提を閉じ、GitHub の数も減らす */
async function close(f: Factory, left = 0, delivery?: string): Promise<void> {
  f.github.close(BLOCKER);
  f.github.blockedBy.set(WAITING, left);
  expect((await f.webhook(closed(), delivery)).status).toBe(200);
}

async function wait(f: Factory, seconds = UNBLOCKED_DELAY_SECONDS): Promise<void> {
  await f.advance(seconds * 1000);
  await f.settle();
}

const listReads = (f: Factory) =>
  f.github.calls.filter((c) => c.path.endsWith("/dependencies/blocking"));

describe("前提の Issue が閉じたとき", () => {
  it.each([
    ["実装", GO],
    ["整え", ["next:refine"]],
  ])("毎時の突き合わせを待たずに、待っていた Issue の%sを起動する", async (_, labels) => {
    const f = await waiting({ labels });
    await close(f);
    expect(listReads(f), "受け口では読まない").toEqual([]);
    await wait(f);
    expect(fired(f, [WAITING])).toEqual([WAITING]);
    expect(listReads(f)).toHaveLength(1);
  });

  it("ほかの前提が開いていれば、起動しない", async () => {
    const f = await waiting({ open: 2 });
    await close(f, 1);
    await wait(f);
    expect(f.fire.fired).toBe(0);
    expect(await f.planOf(WAITING)).toMatchObject({ job: null, blockedBy: 1 });
  });

  it("閉じた直後のほかの合図で前の数を読んでも、後の見直しで起動する", async () => {
    const f = await waiting();
    await f.webhook(closed());
    await poke(f, WAITING);
    await f.settle(3);
    expect(f.fire.fired, "GitHub がまだ前の数を返している").toBe(0);
    f.github.blockedBy.set(WAITING, 0);
    await wait(f);
    expect(f.fire.fired).toBe(1);
  });

  it("同じ出来事が 2 回届いても、起動は 1 回だけ", async () => {
    const f = await waiting();
    await close(f, 0, "same-delivery");
    await close(f, 0, "same-delivery");
    await wait(f);
    await close(f);
    await wait(f);
    expect(f.fire.fired).toBe(1);
  });

  it("人の番の Issue は、起動しない", async () => {
    const f = await waiting({ labels: STOP });
    await close(f);
    await wait(f);
    expect(f.fire.fired).toBe(0);
  });

  it("枠が空いていなければ、起動しない", async () => {
    const f = await Factory.create();
    f.extraVars = { WIP_LIMIT_PER_OWNER: "1" };
    await put(f, [9380], GO);
    f.github.dependencies.set(WAITING, [BLOCKER]);
    f.github.blockedBy.set(WAITING, 1);
    await put(f, [WAITING], GO);
    await close(f);
    await wait(f);
    expect(fired(f, [9380, WAITING])).toEqual([9380]);
  });

  it("触るファイルが作業中の Issue と重なれば、起動しない", async () => {
    const body = "## 触るファイルの見積もり\n\n- `src/a.ts`\n";
    const f = await Factory.create();
    f.github.bodies.set(9381, body);
    await implemented(f, 9381);
    f.github.bodies.set(WAITING, body);
    f.github.dependencies.set(WAITING, [BLOCKER]);
    f.github.blockedBy.set(WAITING, 1);
    await put(f, [WAITING], GO);
    await close(f);
    await wait(f);
    expect(fired(f, [WAITING])).toEqual([]);
    expect(await f.planOf(WAITING)).toMatchObject({ overlapWith: [9381] });
  });

  it("影では起動しない", async () => {
    const f = await waiting({ mode: "shadow" });
    await close(f);
    await wait(f);
    expect(f.fire.fired).toBe(0);
  });

  it("待ちがいくつもあって枠が 1 つなら、起動の順は毎時の突き合わせと同じ", async () => {
    const first = async (wake: (f: Factory) => Promise<void>) => {
      const f = await Factory.create();
      f.extraVars = { WIP_LIMIT_PER_OWNER: "1" };
      for (const [issue, priority] of [
        [9372, "priority:p3"],
        [9373, "priority:p2"],
        [9374, "priority:p1"],
      ] as const) {
        f.github.dependencies.set(issue, [BLOCKER]);
        f.github.blockedBy.set(issue, 1);
        await put(f, [issue], [...GO, priority]);
      }
      f.github.close(BLOCKER);
      for (const issue of [9372, 9373, 9374]) f.github.blockedBy.set(issue, 0);
      await wake(f);
      return fired(f, [9372, 9373, 9374]);
    };
    const hourly = await first(async (f) => {
      await f.cron();
      await f.settle();
    });
    const event = await first(async (f) => {
      await f.webhook(closed());
      await wait(f);
    });
    expect(event).toHaveLength(1);
    expect(event).toEqual(hourly);
  });
});

describe("待っている Issue の一覧の読み", () => {
  it("待っている Issue が無ければ、増える読みは 1 回だけ", async () => {
    const f = await Factory.create();
    f.github.close(BLOCKER);
    await f.webhook(closed());
    // 閉じた Issue そのものの見直しは、前からある読み
    await f.settle();
    const before = f.github.calls.length;
    await wait(f);
    expect(f.github.calls.slice(before).map((c) => c.path)).toEqual([
      `/repos/owner/repo/issues/${BLOCKER}/dependencies/blocking`,
    ]);
  });

  it("別のリポジトリの Issue の番号では、同じ番号の Issue を見直さない", async () => {
    const f = await waiting();
    f.github.dependencies.delete(WAITING);
    f.github.foreignDependents.set(BLOCKER, [WAITING]);
    await close(f);
    await wait(f);
    expect(f.fire.fired).toBe(0);
  });

  it("1 ページに収まらなければ、続きも読む", async () => {
    const f = await waiting();
    f.github.dependencies.delete(WAITING);
    for (let i = 0; i < 100; i++) {
      f.github.dependencies.set(20_000 + i, [BLOCKER]);
      f.github.close(20_000 + i);
    }
    f.github.dependencies.set(WAITING, [BLOCKER]);
    await close(f);
    await wait(f);
    expect(listReads(f)).toHaveLength(2);
    expect(f.fire.fired).toBe(1);
  });

  it("一時的に読めなければ、受け直す", async () => {
    const f = await waiting();
    const failed = failOnce(f, {
      hits: (r) => r.url.includes("/dependencies/blocking"),
      reached: false,
      after: () => undefined,
    });
    await close(f);
    await wait(f);
    expect(failed()).toBe(true);
    expect(f.fire.fired).toBe(0);
    await wait(f, 600);
    expect(f.fire.fired).toBe(1);
  });

  it("オーケストレーターに届かなければ、受け直す", async () => {
    const f = await waiting();
    await close(f);
    f.directorDown = true;
    await wait(f);
    expect(f.fire.fired).toBe(0);
    f.directorDown = false;
    await wait(f, 600);
    expect(f.fire.fired).toBe(1);
  });

  it.each([
    ["権限が無い", 403, { message: "Resource not accessible by integration" }],
    ["形が合わない", 200, { message: "一覧でない" }],
  ])("読めなくても（%s）受け口は落ちず、毎時の突き合わせが拾う", async (_, status, body) => {
    const f = await waiting();
    const real = f.github.fetch;
    f.github.fetch = (input, init) =>
      new Request(input, init).url.includes("/dependencies/blocking")
        ? Promise.resolve(Response.json(body, { status }))
        : real(input, init);
    await close(f);
    await wait(f, 600);
    expect(f.fire.fired).toBe(0);
    expect(f.statusQueue).toEqual([]);
    await f.cron();
    await f.settle();
    expect(f.fire.fired).toBe(1);
  });

  it("キューに積めなくても受け口は落ちず、毎時の突き合わせが拾う", async () => {
    const f = await waiting();
    f.queueDown = true;
    await close(f);
    f.queueDown = false;
    await wait(f);
    expect(f.fire.fired).toBe(0);
    await f.cron();
    await f.settle();
    expect(f.fire.fired).toBe(1);
  });
});
