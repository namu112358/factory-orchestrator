/**
 * 起動の口ごとの回数をオーケストレーターが数え、残りが少ないときは直しと実装を先に通す（core/fire-budget.ts）。
 * 受け口からオーケストレーター・起動の受け手・/claim まで流す。外は偽の /fire と偽の GitHub だけ。値はすべて作り物。
 */
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Factory } from "./support/factory.ts";
import { FakeFire } from "./support/fake-fire.ts";
import { HOUR, MIN } from "./support/inputs.ts";
import { checks, fires, GO, implemented, label, poke, SHA } from "./support/plan-flow.ts";
import { clearRecords } from "./support/records.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

/** 1 時間に 6 回・残り 3 回でリファインメント・残り 1 回で実装を待たせる。枠は広くして、関門で待たせない */
const SMALL = {
  FIRE_LIMIT: "6",
  FIRE_HOLD_REFINE_AT: "3",
  FIRE_HOLD_IMPLEMENT_AT: "1",
  WIP_LIMIT_PER_OWNER: "9",
  WIP_LIMIT_REFINE_PRIORITY_PER_OWNER: "9",
};

/**
 * リファインメントを起動し、取って refined-interactive で終える（その後は人が対話のセッションで進めるので、起動しない）。
 * refined で終えると、オーケストレーターが着手の合図を写して同じ見直しで実装を起動するので、起動の回数を数えるこの試験では使わない
 */
async function refined(f: Factory, issue: number): Promise<void> {
  await label(f, issue, ["next:refine"]);
  await f.settle();
  const claim = await f.claim(issue, 1, `session-${issue}`);
  expect(claim).toMatchObject({ claimed: true, job: "refine" });
  await f.settle();
  expect(await f.done(issue, 1, "refined-interactive", claim.token as string)).toBe(200);
  await f.settle();
  expect(await f.planOf(issue)).toMatchObject({ phase: "human-driven" });
}

describe("起動の回数を数えて絞る", () => {
  it("残りが少ないとき、リファインメントと実装は待ち、直しは起動する。1 時間たつと待たせた起動が出る。/state に口ごとの回数が出る", async () => {
    const f = await Factory.create("live");
    f.extraVars = { ...SMALL };
    // 1 回め: 実装（PR を作ってレビュー待ち）。2・3 回め: リファインメント
    await implemented(f, 23801);
    await refined(f, 23802);
    await refined(f, 23803);
    expect(f.fire.fired).toBe(3);

    // 残り 3: リファインメントは起動せず待つ（人待ちにしない）
    await label(f, 23804, ["next:refine"]);
    await f.settle();
    expect(await f.planOf(23804)).toMatchObject({ turn: "waiting", job: "refine", wait: null });
    expect(fires(f, 23804)).toHaveLength(0);

    // 残り 3: 実装は起動する（4 回め。残り 2）
    await label(f, 23805, GO);
    await f.settle();
    expect(fires(f, 23805)).toHaveLength(1);
    const impl = await f.claim(23805, 1, "session-23805");
    expect(impl).toMatchObject({ claimed: true, job: "implement" });

    // 残り 2: 直しは起動する（5 回め。残り 1）
    checks(f, SHA(23801), "failure", "success");
    await poke(f, 23801);
    await f.settle();
    expect(fires(f, 23801)).toHaveLength(2);
    const fix = await f.claim(23801, 2, "session-23801");
    expect(fix).toMatchObject({ claimed: true, job: "fix" });

    // 残り 1: 実装も待つ
    await label(f, 23806, GO);
    await f.settle();
    expect(await f.planOf(23806)).toMatchObject({ turn: "waiting", job: "implement", wait: null });
    expect(fires(f, 23806)).toHaveLength(0);

    expect(await f.stub.firePorts()).toEqual([
      {
        port: "default",
        calls: 5,
        remaining: 1,
        holding: ["refine-priority", "refine-scope", "implement"],
      },
    ]);

    // 1 時間たつと、呼んだ回数が幅の外へ出て、待たせた起動が出る（作業中の回は生存を知らせ続ける）
    await f.advanceWorking(f.now + HOUR, [
      [23805, 1],
      [23801, 2],
    ]);
    await f.settle();
    expect(fires(f, 23804)).toHaveLength(1);
    expect(fires(f, 23806)).toHaveLength(1);
    expect(await f.planOf(23804)).toMatchObject({ turn: "ai", run: 1 });
    expect(await f.planOf(23806)).toMatchObject({ turn: "ai", run: 1 });
    expect(await f.stub.firePorts()).toEqual([
      { port: "default", calls: 2, remaining: 4, holding: [] },
    ]);
  });

  it("口の残りで待たせている Issue は関門の枠を取らない。前から待たせている実装があっても、直しは空いた枠で起動する", async () => {
    const f = await Factory.create("live");
    // 1 時間に 4 回・残り 2 回でリファインメント・残り 1 回で実装を待たせる。実装の枠は 1 人 2 つ
    f.extraVars = {
      FIRE_LIMIT: "4",
      FIRE_HOLD_REFINE_AT: "2",
      FIRE_HOLD_IMPLEMENT_AT: "1",
      WIP_LIMIT_PER_OWNER: "2",
      WIP_LIMIT_REFINE_PRIORITY_PER_OWNER: "9",
    };
    // 1 回め: 実装（レビュー待ちで枠を 1 つ取る）。2 回め: リファインメント。3 回め: 実装（作業中で枠を 1 つ取る。残り 1）
    await implemented(f, 23811);
    await refined(f, 23812);
    await label(f, 23813, GO);
    await f.settle();
    expect(await f.claim(23813, 1, "session-23813")).toMatchObject({ claimed: true });
    await f.settle();
    // 枠も埋まり、口の残りも少ない: 実装は待つ
    await label(f, 23814, GO);
    await f.settle();
    expect(await f.planOf(23814)).toMatchObject({ turn: "waiting", job: "implement" });
    // 直しの待ちに入ると、レビュー待ちの枠が空く。前から待っている実装（待たせている）に枠を取られず、直しを起動する
    checks(f, SHA(23811), "failure", "success");
    await poke(f, 23811);
    await f.settle();
    expect(fires(f, 23811)).toHaveLength(2);
    expect(await f.planOf(23811)).toMatchObject({ turn: "ai", run: 2 });
    expect(fires(f, 23814)).toHaveLength(0);
  });

  it("429 の待ちの中の口は、数えが少なくても残りが無いと扱う。控えの口の残りをリファインメントに使わず、待ちが明けてから起動する", async () => {
    const f = await Factory.create("live");
    const URL_1 = "https://fire-1.invalid/v1/claude_code/routines/trig_1/fire";
    const URL_2 = "https://fire-2.invalid/v1/claude_code/routines/trig_2/fire";
    f.extraVars = {
      ...SMALL,
      ROUTINE_FIRE_PORTS_DEV_A: JSON.stringify([
        { url: URL_1, token: "test-token-1" },
        { url: URL_2, token: "test-token-2" },
      ]),
    };
    const [p1, p2] = [new FakeFire(), new FakeFire()];
    f.fireByUrl.set(URL_1, p1);
    f.fireByUrl.set(URL_2, p2);
    // 1 つめの口は 429 の待ちの中（30 分後まで。数えは 0）。2 つめの口は 3 回呼んだ（残り 3。リファインメントは待つ）
    const now = f.now;
    await runInDurableObject(f.stub, (_i, state) => {
      state.storage.sql.exec(
        "INSERT INTO fire_ports (port, limited_until) VALUES ('login:dev-a', ?)",
        now + 30 * MIN,
      );
      for (let i = 0; i < 3; i++) {
        state.storage.sql.exec(
          "INSERT INTO fire_calls (port, at) VALUES ('login:dev-a#2', ?)",
          now - (i + 1) * MIN,
        );
      }
    });
    f.github.labels.set(23821, new Set(["next:refine"]));
    f.github.issueAssignees.set(23821, ["dev-a"]);
    // dev-a が next:refine を付けた（回の持ち主は dev-a。その人の口の並びで起動する）
    await f.webhook({
      event: "issues",
      payload: {
        action: "labeled",
        issue: {
          number: 23821,
          updated_at: new Date(f.now).toISOString(),
          labels: [{ name: "next:refine" }],
          user: { login: "dev-a" },
        },
        label: { name: "next:refine" },
        sender: { login: "dev-a" },
      },
    });
    await f.settle();
    expect([p1.calls.length, p2.calls.length]).toEqual([0, 0]);
    expect(await f.planOf(23821)).toMatchObject({ turn: "waiting", job: "refine", wait: null });

    // 429 の待ちが明けると、1 つめの口（数えは 0）で起動する
    await f.advance(31 * MIN);
    await f.settle();
    expect([p1.calls.length, p2.calls.length]).toEqual([1, 0]);
    expect(await f.planOf(23821)).toMatchObject({ turn: "ai", run: 1 });
  });
});
