/**
 * 触るファイルが重なる仕事が動いている間は、実装に着手しない（Issue #763）。値はすべて作り物。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clearRecords, Factory } from "./support/factory.ts";
import { fires, GO, implemented, label, poke, PR, pullOf } from "./support/plan-flow.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

const estimate = (...paths: string[]) =>
  `## 目的\n\n試し\n\n## 触るファイルの見積もり\n\n${paths.map((p) => `- \`${p}\`（直す）`).join("\n")}\n`;

const filesReads = (f: Factory, pr: number) =>
  f.github.calls.filter((c) => c.path.endsWith(`/pulls/${pr}/files`)).length;

/** A（9701）の PR がレビュー待ちで開いている。B（9702）は A と重なり、C（9703）は重ならない */
async function scene(f: Factory, bEstimate = ["src/a.ts"]): Promise<void> {
  f.extraVars = { WIP_LIMIT_PER_OWNER: "2" };
  f.github.bodies.set(9701, estimate("src/a.ts", "test/a.test.ts"));
  await implemented(f, 9701);
  f.github.bodies.set(9702, estimate(...bEstimate));
  f.github.bodies.set(9703, estimate("src/z.ts"));
  await label(f, 9702, GO);
  await f.settle();
  await label(f, 9703, GO);
  await f.settle();
}

describe("触るファイルの重なりで、実装の着手を待たせる", () => {
  it("動いている Issue の見積もりと重なる待ちは起動しない。理由は /state の overlapWith。重ならない待ちは、止めた待ちに枠をふさがれずに起動する", async () => {
    const f = await Factory.create("live");
    await scene(f);
    expect(fires(f, 9702)).toHaveLength(0);
    expect(await f.planOf(9702)).toMatchObject({
      phase: "implement-wait",
      turn: "waiting",
      overlapWith: [9701],
    });
    // 枠は 2（A が 1 つ使う）。止めた B が先に待っていても、C が残りの 1 つを使う
    expect(fires(f, 9703)).toHaveLength(1);
    expect(await f.planOf(9703)).toMatchObject({ turn: "ai", overlapWith: null });
  });

  it("重なっていた PR がマージされたら、止めていた待ちを見直して起動する", async () => {
    const f = await Factory.create("live");
    await scene(f);
    expect(fires(f, 9702)).toHaveLength(0);
    const pull = pullOf(f, 9701);
    if (pull) {
      pull.state = "closed";
      pull.mergedAt = new Date().toISOString();
    }
    await poke(f, 9701);
    await f.settle();
    expect(fires(f, 9702)).toHaveLength(1);
    expect(await f.planOf(9702)).toMatchObject({ turn: "ai", overlapWith: null });
  });

  it("待ちが現れたら、開いた PR の変更ファイルを頭ごとに 1 回読み、見積もりより先に使う。重ならなければ起動する", async () => {
    const f = await Factory.create("live");
    f.github.files.set(PR(9701), [{ filename: "src/a.ts", status: "modified" }]);
    await scene(f, ["test/a.test.ts"]);
    expect(filesReads(f, PR(9701))).toBe(1);
    expect(fires(f, 9702), "PR は test/a.test.ts を触らないので起動する").toHaveLength(1);
    // 同じ頭では読み直さない
    await poke(f, 9701);
    await f.settle();
    expect(filesReads(f, PR(9701))).toBe(1);
  });

  it("待ちが無ければ、PR の変更ファイルを読まない", async () => {
    const f = await Factory.create("live");
    f.github.bodies.set(9704, estimate("src/a.ts"));
    await implemented(f, 9704);
    await poke(f, 9704);
    await f.settle();
    expect(filesReads(f, PR(9704))).toBe(0);
  });

  it("見積もりの無い待ちは止めない", async () => {
    const f = await Factory.create("live");
    f.github.bodies.set(9705, estimate("src/a.ts"));
    await implemented(f, 9705);
    await label(f, 9706, GO);
    await f.settle();
    expect(fires(f, 9706)).toHaveLength(1);
  });

  it("PLAN_OVERLAP_GATE が false なら、重なっても止めない", async () => {
    const f = await Factory.create("live");
    f.extraVars = { PLAN_OVERLAP_GATE: "false" };
    f.github.bodies.set(9707, estimate("src/a.ts"));
    await implemented(f, 9707);
    f.github.bodies.set(9708, estimate("src/a.ts"));
    await label(f, 9708, GO);
    await f.settle();
    expect(fires(f, 9708)).toHaveLength(1);
  });
  it("動いている側の Issue が読めなくなった（not-found）ら、動いている側から外し、止めていた待ちを見直して起動する", async () => {
    const f = await Factory.create("live");
    await scene(f);
    expect(fires(f, 9702)).toHaveLength(0);
    f.extraVars = { WIP_LIMIT_PER_OWNER: "3" };
    f.github.labels.delete(9701);
    await poke(f, 9701);
    await f.settle();
    expect(fires(f, 9702)).toHaveLength(1);
    expect(await f.planOf(9702)).toMatchObject({ turn: "ai", overlapWith: null });
  });

  it("実装の待ちが現れたら、変更ファイルをまだ読んでいない開いた PR の Issue に読ませ、次の見直しで重なりに数える", async () => {
    const f = await Factory.create("live");
    f.extraVars = { WIP_LIMIT_PER_OWNER: "1" };
    // A は見積もりの無い PR（人の PR や、見積もりの前にリファインメントした Issue）
    await implemented(f, 9721);
    f.github.files.set(PR(9721), [{ filename: "src/a.ts", status: "modified" }]);
    f.github.bodies.set(9722, estimate("src/a.ts"));
    await label(f, 9722, GO);
    await f.settle();
    expect(filesReads(f, PR(9721)), "B が待ちに入った合図で A を見直して読む").toBe(1);
    expect(fires(f, 9722), "枠が埋まっている").toHaveLength(0);
    f.extraVars = { WIP_LIMIT_PER_OWNER: "2" };
    await poke(f, 9722);
    await f.settle();
    expect(fires(f, 9722)).toHaveLength(0);
    expect(await f.planOf(9722)).toMatchObject({ turn: "waiting", overlapWith: [9721] });
  });
});
