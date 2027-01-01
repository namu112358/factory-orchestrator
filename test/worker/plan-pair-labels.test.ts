/**
 * 2 体で実装するかのラベル（pair:use・pair:skip）は、オーケストレーターの判定に効かない。ラベルを読むのは手順書だけ
 * （docs/design/routines.md の「2 体で実装する設定」）。受け口からオーケストレーター・偽の GitHub まで通して確かめる。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Factory } from "./support/factory.ts";
import { GO, label } from "./support/plan-flow.ts";
import { clearRecords } from "./support/records.ts";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
});

afterEach(() => {
  vi.useRealTimers();
});

const PAIR = ["pair:skip", "pair:use"];

/** 合図の無い・人が進める・実装に回す Issue を、ラベルの有無を steps の順に替えて見直したときの、それぞれの台帳と起動の回数 */
async function flow(steps: readonly boolean[]) {
  await clearRecords();
  vi.setSystemTime(0);
  const f = await Factory.create("live");
  const seen: unknown[] = [];
  for (const labelled of steps) {
    const extra = labelled ? PAIR : [];
    await label(f, 9192, extra);
    await label(f, 9193, ["next:human", ...extra]);
    await label(f, 9194, [...GO, ...extra]);
    await f.settle();
    for (const issue of [9192, 9193, 9194]) seen.push(await f.planOf(issue));
    seen.push(f.fire.fired);
  }
  return { seen, labels: f.github.labelsOf(9192) };
}

describe("2 体で実装するかのラベル", () => {
  it("pair:use・pair:skip を付けても外しても、起動・待ち・人の番は変わらない", async () => {
    const { seen } = await flow([false, false]);
    expect(seen[1], "人の番").toMatchObject({ phase: "human-driven", run: null });
    expect(seen[2], "起動した").toMatchObject({ run: 1, turn: "ai" });
    expect(seen[3], "起動は 1 回").toBe(1);
    const added = await flow([false, true]);
    expect(added.seen, "後から付けた").toEqual(seen);
    expect(added.labels, "オーケストレーターは外さない").toEqual(PAIR);
    expect((await flow([true, false])).seen, "後から外した").toEqual(seen);
  });
});
