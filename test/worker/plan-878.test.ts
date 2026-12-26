/**
 * Issue #878: オーケストレーターが、このリポジトリの PR に付いた門のチェックを覚え、付くはずの門だけを欠けたと読むのを、受け口から通して確かめる。
 * 値はすべて作り物。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  GATE_CHECKS,
  GATE_KNOWN_MS,
  GATE_MISSING_MS,
  PULLFROG_APP_SLUG,
  PULLFROG_CHECK_NAME,
} from "../../src/flow/core/rules.ts";
import { clearRecords, Factory } from "./support/factory.ts";
import { approvable, poke, pullOf, SHA } from "./support/plan-flow.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

const NAMES = GATE_CHECKS.map((g) => g.name);
const [LATE = "", ...REST] = NAMES;

/** CI とレビューが通り、names の門が付いた頭 */
function gates(f: Factory, sha: string, names: readonly string[]): void {
  const done = (name: string, slug?: string) => ({
    name,
    status: "completed",
    conclusion: "success",
    completed_at: new Date(Date.now()).toISOString(),
    ...(slug === undefined ? {} : { app: { slug } }),
  });
  f.github.checks.set(sha, [
    done("check"),
    done(PULLFROG_CHECK_NAME, PULLFROG_APP_SLUG),
    ...GATE_CHECKS.filter((g) => names.includes(g.name)).map((g) => done(g.name, g.appSlug)),
  ]);
}

async function review(f: Factory, issue: number, names: readonly string[]): Promise<void> {
  gates(f, SHA(issue), names);
  await poke(f, issue);
  await f.settle();
}

async function later(f: Factory, issue: number, ms: number): Promise<void> {
  vi.setSystemTime(Date.now() + ms);
  await poke(f, issue);
  await f.settle();
}

const updates = (f: Factory) => f.github.writes.filter((w) => w.path.endsWith("/update-branch"));

describe("門のチェックが付かない AI が作った PR（Issue #878）", () => {
  it("前の PR に付いた門が付かない → 取り込みを 1 回頼む。遅れて付けば Approve 待ちに戻る", async () => {
    const f = await Factory.create("live");
    await approvable(f, 9871);
    await review(f, 9871, NAMES);
    await approvable(f, 9872);
    const pull = pullOf(f, 9872);
    if (!pull) throw new Error("PR がありません");
    pull.behindBy = 1;
    await review(f, 9872, REST);
    expect(await f.planOf(9872)).toMatchObject({ phase: "approve-wait" });
    expect(updates(f)).toHaveLength(0);
    await later(f, 9872, GATE_MISSING_MS);
    expect(updates(f)).toHaveLength(1);
  });

  it("取り込むものが無ければ人待ち（gate-missing）。同じ頭に遅れて付けば解ける", async () => {
    const f = await Factory.create("live");
    await approvable(f, 9873);
    await review(f, 9873, NAMES);
    await review(f, 9873, REST);
    await later(f, 9873, GATE_MISSING_MS);
    expect(await f.planOf(9873)).toMatchObject({ phase: "human-wait", wait: "gate-missing" });
    expect(f.github.labelsOf(9873)).toContain("state:needs-help");
    await review(f, 9873, NAMES);
    expect(await f.planOf(9873)).toMatchObject({ phase: "approve-wait", wait: null });
    expect(f.github.labelsOf(9873)).not.toContain("state:needs-help");
  });

  it("一部の App だけを入れたリポジトリでは、付いたことの無い門を待たない", async () => {
    const f = await Factory.create("live");
    await approvable(f, 9874);
    await review(f, 9874, REST);
    await later(f, 9874, GATE_MISSING_MS * 2);
    expect(LATE).not.toBe("");
    expect(await f.planOf(9874)).toMatchObject({ phase: "approve-wait" });
    expect(updates(f)).toHaveLength(0);
  });

  it("App を外したリポジトリでは、GATE_KNOWN_MS が過ぎれば待たない", async () => {
    const f = await Factory.create("live");
    await approvable(f, 9875);
    await review(f, 9875, NAMES);
    vi.setSystemTime(Date.now() + GATE_KNOWN_MS);
    await review(f, 9875, REST);
    await later(f, 9875, GATE_MISSING_MS);
    expect(await f.planOf(9875)).toMatchObject({ phase: "approve-wait" });
    expect(updates(f)).toHaveLength(0);
  });
});
