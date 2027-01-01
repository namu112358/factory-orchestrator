/** AI の回が作った PR に next:human を付ける・外すのを、受け口・偽の GitHub・台帳まで通す。値はすべて作り物 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { OUTSIDE_DEADLINE_MS } from "../../src/flow/core/rules.ts";
import { deliver } from "./support/attended.ts";
import { Factory } from "./support/factory.ts";
import {
  checks,
  fires,
  GO,
  implemented,
  labelWrites,
  poke,
  PR,
  pullOf,
  put,
  SHA,
  sweepOver,
} from "./support/plan-flow.ts";
import { clearRecords } from "./support/records.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

/** PR に next:human を付ける・外す */
async function hold(f: Factory, issue: number, on: boolean): Promise<void> {
  f.github.labels.set(PR(issue), new Set(on ? ["next:human"] : []));
  await deliver(f, pullOf(f, issue)!, on ? "labeled" : "unlabeled");
  await f.settle();
}

describe("AI の回が作った PR の next:human", () => {
  it("付いている間は検査が通っても draft のままで、外すと、毎時の突き合わせを待たずに Ready にする", async () => {
    const f = await Factory.create("live");
    await implemented(f, 8501);
    await hold(f, 8501, true);
    checks(f, SHA(8501), "success");
    await poke(f, 8501);
    await f.settle();
    expect(pullOf(f, 8501)?.draft).toBe(true);
    expect(f.github.labelsOf(8501)).toContain("state:working");
    await hold(f, 8501, false);
    expect(pullOf(f, 8501)?.draft).toBe(false);
  });

  it("Ready の頼みを積んだ後に付いたら、書く直前に捨てる。外すと、もう一度頼む", async () => {
    const f = await Factory.create("live");
    await implemented(f, 8502);
    checks(f, SHA(8502), "success");
    const real = f.github.fetch;
    const reads = vi.fn<() => void>();
    f.github.fetch = (input, init) => {
      // 見直しは一覧で読み終えている。この後の、PR 1 つの読みから付いて見える
      if (new URL(new Request(input, init).url).pathname.endsWith(`/pulls/${PR(8502)}`)) {
        reads();
        f.github.labels.set(PR(8502), new Set(["next:human"]));
      }
      return real(input, init);
    };
    await poke(f, 8502);
    await f.settle();
    f.github.fetch = real;
    expect(reads).toHaveBeenCalled();
    expect(await f.planOf(8502)).toMatchObject({ phase: "approve-wait" });
    expect(pullOf(f, 8502)?.draft, "捨てた").toBe(true);
    await hold(f, 8502, true);
    await hold(f, 8502, false);
    expect(pullOf(f, 8502)?.draft).toBe(false);
  });

  it("検査が落ちても直しを起動せず、外すと起動する", async () => {
    const f = await Factory.create("live");
    await implemented(f, 8503);
    await hold(f, 8503, true);
    checks(f, SHA(8503), "failure");
    await poke(f, 8503);
    await f.cron();
    await f.settle();
    expect(await f.planOf(8503)).toMatchObject({ turn: "outside", phase: "fix-wait", wait: null });
    expect(fires(f, 8503)).toHaveLength(1);
    await hold(f, 8503, false);
    expect(await f.planOf(8503)).toMatchObject({ turn: "ai", job: "fix" });
    expect(fires(f, 8503)).toHaveLength(2);
  });

  it("付けたときに動いていた直しの回は、降ろさず、/done を受ける。その後は次を起動しない", async () => {
    const f = await Factory.create("live");
    await implemented(f, 8504);
    checks(f, SHA(8504), "failure");
    await poke(f, 8504);
    await f.settle();
    const claim = await f.claim(8504, 2, "session-8504-fix");
    const written = labelWrites(f, 8504).length;
    await hold(f, 8504, true);
    expect(await f.planOf(8504)).toMatchObject({ turn: "ai", phase: "fixing" });
    expect(await f.stub.heldByAi(8504)).toBe(true);
    const pull = pullOf(f, 8504)!;
    pull.sha = SHA(85_041);
    checks(f, pull.sha, "failure");
    expect(await f.done(8504, 2, "fixed", claim.token as string)).toBe(200);
    await f.settle();
    expect(fires(f, 8504)).toHaveLength(2);
    expect(await f.stub.heldByAi(8504)).toBe(true);
    expect(labelWrites(f, 8504), "Issue の state:working に触らない").toHaveLength(written);
  });

  it("空けた枠がほかの仕事で埋まっていたら、外した後の起こし直しは待たせる", async () => {
    const f = await Factory.create("live");
    f.extraVars = { WIP_LIMIT_PER_OWNER: "1" };
    await implemented(f, 8505);
    await hold(f, 8505, true);
    await f.advance(OUTSIDE_DEADLINE_MS + 60_000);
    await sweepOver(f, 8505);
    await put(f, [8506], GO);
    expect(fires(f, 8506), "止めた PR の枠で始まる").toHaveLength(1);
    await hold(f, 8505, false);
    expect(fires(f, 8505)).toHaveLength(1);
    expect(await f.planOf(8505)).toMatchObject({ turn: "waiting", job: "rereview" });
  });
});
