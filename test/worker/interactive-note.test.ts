/**
 * refined-interactive を受けたときの、オーケストレーターが決まった文のコメントを Issue に 1 回だけ書く扱い。
 * 受け口からオーケストレーター・キュー・/claim・/done・偽の GitHub まで通す。影では書かず、書くはずだった中身を見直しの記録に残す。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { interactiveNote } from "../../src/flow/core/interactive-note.ts";
import { byCodeUnit } from "../../src/flow/core/order.ts";
import { ASSESSED, Factory } from "./support/factory.ts";
import { label, poke } from "./support/plan-flow.ts";
import { clearRecords, rows } from "./support/records.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

async function refineUntilDone(f: Factory, issue: number, outcome: string): Promise<void> {
  await label(f, issue, ["next:refine"]);
  await f.settle();
  const claim = await f.claim(issue, 1, `session-${issue}`);
  expect(claim).toMatchObject({ claimed: true, job: "refine" });
  await f.settle();
  expect(await f.done(issue, 1, outcome as "refined", claim.token as string)).toBe(200);
  await f.settle();
}

describe("refined-interactive の決まった文のコメント（Issue #332）", () => {
  it("本物: 理由が書かれていなくても /done を受け、決まった文を Issue に 1 回だけ書く。見直しを重ねても増えない", async () => {
    const f = await Factory.create("live");
    await refineUntilDone(f, 33201, "refined-interactive");
    expect(f.github.comments.get(33201)).toEqual([interactiveNote(1)]);
    const body = f.github.comments.get(33201)?.[0] ?? "";
    expect(body).toContain("next:human");
    expect(body).toContain("next:implement");
    expect(await rows("SELECT issue, run, result FROM comment_writes WHERE issue = 33201")).toEqual(
      [{ issue: 33201, run: 1, result: "written" }],
    );
    await poke(f, 33201);
    await f.settle();
    await poke(f, 33201);
    await f.settle();
    expect(f.github.comments.get(33201)).toHaveLength(1);
  });

  it("同じ回の頼みが 2 度届いても、2 回めは書かない（書いたことを D1 で確かめる）", async () => {
    const f = await Factory.create("live");
    await refineUntilDone(f, 33202, "refined-interactive");
    expect(f.statusQueue).toEqual([]);
    f.statusQueue.push({
      id: "dup-1",
      notBefore: Date.now(),
      attempts: 1,
      body: { kind: "comment", issue: 33202, run: 1, body: interactiveNote(1) },
    });
    await f.pump();
    expect(f.github.comments.get(33202)).toHaveLength(1);
    expect(
      await rows("SELECT result FROM comment_writes WHERE issue = 33202 ORDER BY result DESC"),
    ).toEqual([{ result: "written" }, { result: "unchanged" }]);
  });

  it("next:human を 1 度だけ書き、人が進めている（起動しない。Issue #353）", async () => {
    const f = await Factory.create("live");
    await refineUntilDone(f, 33205, "refined-interactive");
    expect(f.github.labelsOf(33205).toSorted(byCodeUnit)).toEqual(
      ["next:human", ...Object.values(ASSESSED)].toSorted(byCodeUnit),
    );
    expect(await f.planOf(33205)).toMatchObject({ phase: "human-driven" });
    expect(f.fire.fired).toBe(1);
    // 人が next:implement を付けてから next:human を外したら、実装へ進む
    f.github.removeLabel(33205, "next:human");
    f.github.addLabel(33205, "next:implement");
    await poke(f, 33205);
    await f.settle();
    expect(await f.planOf(33205)).toMatchObject({ turn: "ai", run: 2, job: "implement" });
  });

  it("refined（自動に回す）では書かない", async () => {
    const f = await Factory.create("live");
    await refineUntilDone(f, 33203, "refined");
    expect(f.github.comments.get(33203)).toBeUndefined();
  });

  it("影: GitHub に書かず、書くはずだった中身を見直しの記録に残す", async () => {
    const f = await Factory.create("shadow");
    await refineUntilDone(f, 33204, "refined-interactive");
    expect(f.github.comments.get(33204)).toBeUndefined();
    const planned = (
      await rows<{ actions: string }>(
        "SELECT actions FROM plan_shadow WHERE issue = 33204 AND engine = 'plan' ORDER BY at",
      )
    ).flatMap((r) =>
      (JSON.parse(r.actions) as { type: string; run?: number; body?: string }[]).filter(
        (a) => a.type === "comment",
      ),
    );
    expect(planned).toEqual([{ type: "comment", issue: 33204, run: 1, body: interactiveNote(1) }]);
  });
});
