/** チェックが付かない・終わらない、会話で進めた draft の PR を人待ちにする（受け口・偽の GitHub・台帳まで通す）。値はすべて作り物 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { OUTSIDE_DEADLINE_MS, ROUTINE_PR_AUTHOR } from "../../src/flow/core/rules.ts";
import { Factory } from "./support/factory.ts";
import type { FakePull } from "./support/fake-github.ts";
import { pullRequest } from "./support/inputs.ts";
import { checks, fires, SHA } from "./support/plan-flow.ts";
import { clearRecords, count } from "./support/records.ts";

const HOUR = 60 * 60_000;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("会話で進めた draft の PR", () => {
  async function deliver(f: Factory, pull: FakePull): Promise<void> {
    const w = pullRequest(1, pull.number, f.now, "opened");
    const was = w.payload.pull_request;
    const pull_request = {
      ...was,
      state: pull.state,
      draft: pull.draft,
      user: { login: ROUTINE_PR_AUTHOR },
      head: { ...was.head, ref: pull.ref, sha: pull.sha },
    };
    await f.webhook({ event: w.event, payload: { ...w.payload, pull_request } });
    await f.settle();
  }
  function opened(f: Factory, number: number, labels: string[] = []): FakePull {
    const pull: FakePull = {
      number,
      ref: "someone/thread-x",
      sha: SHA(number),
      state: "open",
      draft: true,
      mergedAt: null,
      assignees: ["someone"],
    };
    f.github.pulls.push(pull);
    f.github.labels.set(number, new Set(labels));
    return pull;
  }
  const told = (pr: number) =>
    count(
      `SELECT COUNT(*) AS n FROM plan_shadow WHERE issue = ${pr} AND actions LIKE '%"type":"wait"%'`,
    );

  it.each([
    ["設定の名前が付かない", 7502, (f: Factory, sha: string) => f.github.checks.set(sha, [])],
    [
      "設定の名前のチェックが終わらない",
      7503,
      (f: Factory, sha: string) => {
        checks(f, sha, "success");
        const runs = f.github.checks.get(sha) ?? [];
        const stalled = { status: "in_progress", conclusion: null };
        f.github.checks.set(
          sha,
          runs.map((r) => (r.name === "check" ? { ...r, ...stalled } : r)),
        );
      },
    ],
  ])("%s まま 4 時間で 1 回だけ人待ち。付いて通れば解けて Ready", async (_, number, stall) => {
    const f = await Factory.create("live");
    const pull = opened(f, number);
    stall(f, pull.sha);
    await deliver(f, pull);
    expect(await f.planOf(number)).toMatchObject({ phase: "human-driven", wait: null });
    await f.advance(OUTSIDE_DEADLINE_MS - 60_000);
    await f.settle();
    expect(await told(number)).toBe(0);
    await f.advance(2 * 60_000);
    await f.settle();
    expect(await f.planOf(number)).toMatchObject({ phase: "human-wait", wait: "expired" });
    expect(f.github.labelsOf(number)).toEqual(["state:needs-help"]);

    for (let i = 0; i < 3; i++) {
      await deliver(f, pull);
      await f.advance(2 * HOUR);
      await f.cron();
      await f.settle();
    }
    expect(await f.planOf(number)).toMatchObject({ phase: "human-wait", wait: "expired" });
    expect([await told(number), fires(f, number).length]).toEqual([1, 0]);

    checks(f, pull.sha, "success");
    await deliver(f, pull);
    expect(await f.planOf(number)).toMatchObject({ phase: "human-driven", wait: null });
    expect([pull.draft, f.github.labelsOf(number)]).toEqual([false, []]);
  });

  it("next:human なら、名前が欠けたままでも人待ちにせず、台帳にも載せない", async () => {
    const f = await Factory.create("live");
    const pull = opened(f, 7504, ["next:human"]);
    await deliver(f, pull);
    await f.advance(OUTSIDE_DEADLINE_MS + HOUR);
    await f.cron();
    await f.settle();
    expect(await f.planOf(7504)).toBeUndefined();
    expect(f.github.labelsOf(7504)).toEqual(["next:human"]);
  });
});
