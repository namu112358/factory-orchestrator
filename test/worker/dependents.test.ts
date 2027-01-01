/**
 * 前提の Issue が閉じた出来事から、待っていた Issue を見直して起動するまで。受け口・写しのキュー・オーケストレーター・偽の GitHub
 * まで流し、毎時の突き合わせ（cron）は、確かめるとき以外は呼ばない
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Factory } from "./support/factory.ts";
import { failOnce, fired, GO, implemented, put, STOP } from "./support/plan-flow.ts";
import { clearRecords } from "./support/records.ts";
import {
  blocked,
  itUnblocks,
  type Setup,
  startedByHourly,
  startedAfter,
} from "./support/unblock-flow.ts";

const BLOCKER = 9370;
const WAITING = 9371;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

/** BLOCKER を前提にして、その前提が開いていることにする */
function block(f: Factory, issue = WAITING): void {
  f.github.dependencies.set(issue, [BLOCKER]);
  f.github.blockedBy.set(issue, 1);
}

async function waiting(setup?: Setup): Promise<Factory> {
  const f = await blocked(WAITING, setup);
  f.github.dependencies.set(WAITING, [BLOCKER]);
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

/** 前提を閉じて見直しまで待ち、起動した数を返す */
async function startedByClose(f: Factory, left = 0): Promise<number> {
  await close(f, left);
  return startedAfter(f);
}

const listReads = (f: Factory) =>
  f.github.calls.filter((c) => c.path.endsWith("/dependencies/blocking"));

describe("前提の Issue が閉じたとき", () => {
  itUnblocks(WAITING, waiting, close);

  it.each([
    ["実装", GO],
    ["整え", ["next:refine"]],
  ])("毎時の突き合わせを待たずに、待っていた Issue の%sを起動する", async (_, labels) => {
    const f = await waiting({ labels });
    await close(f);
    expect(listReads(f), "受け口では読まない").toEqual([]);
    await startedAfter(f);
    expect(fired(f, [WAITING])).toEqual([WAITING]);
    expect(listReads(f)).toHaveLength(1);
  });

  it("同じ出来事が 2 回届いても、起動は 1 回だけ", async () => {
    const f = await waiting();
    await close(f, 0, "same-delivery");
    await close(f, 0, "same-delivery");
    await startedAfter(f);
    expect(await startedByClose(f)).toBe(1);
  });

  it("人の番の Issue は、起動しない", async () => {
    expect(await startedByClose(await waiting({ labels: STOP }))).toBe(0);
  });

  it("枠が空いていなければ、起動しない", async () => {
    const f = await Factory.create();
    f.extraVars = { WIP_LIMIT_PER_OWNER: "1" };
    await put(f, [9380], GO);
    block(f);
    await put(f, [WAITING], GO);
    await startedByClose(f);
    expect(fired(f, [9380, WAITING])).toEqual([9380]);
  });

  it("触るファイルが作業中の Issue と重なれば、起動しない", async () => {
    const body = "## 触るファイルの見積もり\n\n- `src/a.ts`\n";
    const f = await Factory.create();
    f.github.bodies.set(9381, body);
    await implemented(f, 9381);
    f.github.bodies.set(WAITING, body);
    block(f);
    await put(f, [WAITING], GO);
    await startedByClose(f);
    expect(fired(f, [WAITING])).toEqual([]);
    expect(await f.planOf(WAITING)).toMatchObject({ overlapWith: [9381] });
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
        block(f, issue);
        await put(f, [issue], [...GO, priority]);
      }
      f.github.close(BLOCKER);
      for (const issue of [9372, 9373, 9374]) f.github.blockedBy.set(issue, 0);
      await wake(f);
      return fired(f, [9372, 9373, 9374]);
    };
    const hourly = await first(async (f) => void (await startedByHourly(f)));
    const event = await first(async (f) => {
      await f.webhook(closed());
      await startedAfter(f);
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
    await startedAfter(f);
    expect(f.github.calls.slice(before).map((c) => c.path)).toEqual([
      `/repos/owner/repo/issues/${BLOCKER}/dependencies/blocking`,
    ]);
  });

  it("別のリポジトリの Issue の番号では、同じ番号の Issue を見直さない", async () => {
    const f = await waiting();
    f.github.dependencies.delete(WAITING);
    f.github.foreignDependents.set(BLOCKER, [WAITING]);
    expect(await startedByClose(f)).toBe(0);
  });

  it("1 ページに収まらなければ、続きも読む", async () => {
    const f = await waiting();
    f.github.dependencies.delete(WAITING);
    for (let i = 0; i < 100; i++) {
      f.github.dependencies.set(20_000 + i, [BLOCKER]);
      f.github.close(20_000 + i);
    }
    f.github.dependencies.set(WAITING, [BLOCKER]);
    expect(await startedByClose(f)).toBe(1);
    expect(listReads(f)).toHaveLength(2);
  });

  it("一時的に読めなければ、受け直す", async () => {
    const f = await waiting();
    const failed = failOnce(f, {
      hits: (r) => r.url.includes("/dependencies/blocking"),
      reached: false,
      after: () => undefined,
    });
    expect(await startedByClose(f)).toBe(0);
    expect(failed()).toBe(true);
    expect(await startedAfter(f, 600)).toBe(1);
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
    expect(await startedAfter(f, 600)).toBe(0);
    expect(f.statusQueue).toEqual([]);
    expect(await startedByHourly(f)).toBe(1);
  });
});
