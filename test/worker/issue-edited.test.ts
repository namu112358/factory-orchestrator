/**
 * Issue の本文を直したら、毎時の突き合わせを待たずに見直す（Issue #2217）。値はすべて作り物。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Factory } from "./support/factory.ts";
import { iso, MIN } from "./support/inputs.ts";
import { fires, GO, implemented, label, start, STOP, sweepOver } from "./support/plan-flow.ts";
import { clearRecords, count } from "./support/records.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

const estimate = (path: string) => `## 触るファイルの見積もり\n\n- \`${path}\`（直す）\n`;

const editedWebhook = (f: Factory, issue: number, changes: object) => ({
  event: "issues",
  payload: {
    action: "edited",
    changes,
    issue: {
      number: issue,
      updated_at: iso(f.now),
      labels: f.github.labelsOf(issue).map((name) => ({ name })),
      user: { login: "someone" },
    },
    sender: { login: "someone" },
  },
});

/** 人が本文を直した: 偽の GitHub の本文を変えてから、Webhook を届ける */
async function rewrite(f: Factory, issue: number, path: string, delivery?: string): Promise<void> {
  f.github.bodies.set(issue, estimate(path));
  await f.advance(MIN);
  const sent = await f.webhook(editedWebhook(f, issue, { body: { from: "前の本文" } }), delivery);
  expect(sent.status).toBe(200);
}

const reviews = (issue: number) =>
  count(`SELECT COUNT(*) AS n FROM plan_shadow WHERE issue = ${issue} AND engine = 'plan'`);

/** holder の PR がレビュー待ちで開いていて、waiter は estimatePath を見積もって実装の合図を持つ */
async function scene(
  holder: number,
  waiter: number,
  estimatePath: string,
  limit = "2",
): Promise<Factory> {
  const f = await Factory.create("live");
  f.extraVars = { WIP_LIMIT_PER_OWNER: limit };
  f.github.bodies.set(holder, estimate("src/a.ts"));
  await implemented(f, holder);
  f.github.bodies.set(waiter, estimate(estimatePath));
  await label(f, waiter, GO);
  await f.settle();
  return f;
}

describe("Issue の本文を直したら見直す", () => {
  it("重なりで待つ Issue の見積もりを直して重ならなくすると起動する。同じ配送が 2 回届いても 1 回", async () => {
    const f = await scene(9601, 9602, "src/a.ts");
    expect(fires(f, 9602)).toHaveLength(0);
    await rewrite(f, 9602, "src/b.ts", "edited-9602");
    await rewrite(f, 9602, "src/b.ts", "edited-9602");
    await f.settle();
    expect(fires(f, 9602)).toHaveLength(1);
    await rewrite(f, 9602, "src/c.ts");
    await f.settle();
    expect(fires(f, 9602), "動いている実装は、直しても起動し直さない").toHaveLength(1);
    expect(await f.planOf(9602)).toMatchObject({ turn: "ai" });
  });

  it("見積もりを直して重なるようになった、まだ始まっていない Issue は起動しない", async () => {
    const f = await scene(9611, 9612, "src/b.ts", "1");
    expect(fires(f, 9612), "枠が埋まっている").toHaveLength(0);
    await rewrite(f, 9612, "src/a.ts");
    await f.settle();
    expect(await f.planOf(9612)).toMatchObject({ turn: "waiting", overlapWith: [9611] });
    f.extraVars = { WIP_LIMIT_PER_OWNER: "2" };
    await sweepOver(f, 9612);
    expect(fires(f, 9612)).toHaveLength(0);
  });

  it("題だけの変更では見直さない", async () => {
    const f = await scene(9621, 9622, "src/a.ts");
    const before = await reviews(9622);
    f.github.bodies.set(9622, estimate("src/b.ts"));
    await f.advance(MIN);
    await f.webhook(editedWebhook(f, 9622, { title: { from: "前の題" } }));
    await f.settle();
    expect(await reviews(9622)).toBe(before);
    expect(fires(f, 9622)).toHaveLength(0);
  });

  it("人の番・next:human・合図の無い Issue は、本文を直しても起動しない", async () => {
    const f = await Factory.create("live");
    const cases = [
      [9631, [...GO, "state:needs-help"]],
      [9632, STOP],
      [9633, []],
    ] as const;
    for (const [issue, labels] of cases) {
      f.github.labels.set(issue, new Set(labels));
      await rewrite(f, issue, "src/a.ts");
      await f.settle();
      expect(fires(f, issue), String(issue)).toHaveLength(0);
    }
    expect(await reviews(9633), "見立ての無い Issue は見直さない").toBe(0);
  });

  it("実装の回の間に本文を直しても、回は止まらない", async () => {
    const f = await Factory.create("live");
    await start(f, 9641);
    await rewrite(f, 9641, "src/b.ts");
    await f.settle();
    expect(await f.planOf(9641)).toMatchObject({ turn: "ai" });
    expect(fires(f, 9641)).toHaveLength(1);
  });
});
