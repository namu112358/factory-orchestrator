/**
 * Issue #878: オーケストレーターが、このリポジトリの PR に付いた門のチェックを覚え、付くはずの門だけを欠けたと読むのを、受け口から通して確かめる。
 * 値はすべて作り物。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { gateRetryMs } from "../../src/director/core/requeue.ts";
import {
  GATE_CHECKS,
  GATE_KNOWN_MS,
  GATE_MISSING_MS,
  GATE_RETRY_TELL,
  PULLFROG_APP_SLUG,
  PULLFROG_CHECK_NAME,
} from "../../src/flow/core/rules.ts";
import { Factory } from "./support/factory.ts";
import { approvable, implemented, poke, pullOf, SHA } from "./support/plan-flow.ts";
import { clearRecords } from "./support/records.ts";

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
    done("pr-title"),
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

/** 門のチェックを待つ間に替わる、n 番めの頭 */
const HEAD = (issue: number, n: number) => SHA(issue * 0x1_0000 + n);

/** 土台より遅れていて、取り込めば n 番めの頭に替わる */
function behind(f: Factory, issue: number, n: number) {
  const pull = pullOf(f, issue);
  if (!pull) throw new Error("PR がありません");
  return Object.assign(pull, { behindBy: 1, mergedSha: HEAD(issue, n) });
}

const updates = (f: Factory) => f.github.writes.filter((w) => w.path.endsWith("/update-branch"));

describe("門のチェックが付かない AI が作った PR（Issue #878）", () => {
  it("付かないたびに間隔を延ばして取り込みを頼み直す。遅れて付けば、数え直して Approve 待ちに戻る", async () => {
    const f = await Factory.create("live");
    await approvable(f, 9871);
    await approvable(f, 9872);
    // 覚えるのは 9872 を Ready にした後（覚えた後は、欠けたまま Ready にならない）
    await review(f, 9871, NAMES);
    const pull = behind(f, 9872, 1);
    await review(f, 9872, REST);
    expect(await f.planOf(9872)).toMatchObject({ phase: "approve-wait", gateRetry: null });
    expect(updates(f)).toHaveLength(0);
    await later(f, 9872, GATE_MISSING_MS);
    expect(pull.sha).toBe(HEAD(9872, 1));
    const retry = (await f.planOf(9872))?.gateRetry;
    expect(retry?.tries).toBe(1);
    expect((retry?.nextAt ?? 0) - Date.now()).toBeGreaterThan(gateRetryMs(1) - 60_000);

    behind(f, 9872, 2);
    gates(f, pull.sha, REST);
    await later(f, 9872, gateRetryMs(1) - 60_000);
    expect(updates(f)).toHaveLength(1);
    await later(f, 9872, GATE_MISSING_MS);
    expect(updates(f)).toHaveLength(2);
    expect(pull.sha).toBe(HEAD(9872, 2));

    gates(f, pull.sha, NAMES);
    await later(f, 9872, 1000);
    expect(await f.planOf(9872)).toMatchObject({ phase: "approve-wait", gateRetry: null });
  });

  it("取り込むものが無ければ、空の commit で頭を替える。何度も付かなければ人待ち（gate-missing）。付けば解ける", async () => {
    const f = await Factory.create("live");
    await approvable(f, 9873);
    const pull = pullOf(f, 9873);
    if (!pull) throw new Error("PR がありません");
    await review(f, 9873, NAMES);
    gates(f, pull.sha, REST);
    for (let n = 1; n <= GATE_RETRY_TELL + 2; n++) {
      pull.emptySha = HEAD(9873, n);
      await poke(f, 9873);
      await f.settle();
      await later(f, 9873, Math.max(gateRetryMs(n - 1), GATE_MISSING_MS));
      expect(pull.sha, `${n} 回め`).toBe(HEAD(9873, n));
      gates(f, pull.sha, REST);
      const wait = n > GATE_RETRY_TELL ? "gate-missing" : null;
      expect(await f.planOf(9873), `${n} 回め`).toMatchObject({ wait, gateRetry: { tries: n } });
    }
    expect(updates(f)).toHaveLength(0);
    expect(f.github.labelsOf(9873)).toContain("state:needs-help");
    gates(f, pull.sha, NAMES);
    await later(f, 9873, 1000);
    expect(await f.planOf(9873)).toMatchObject({ phase: "approve-wait", wait: null });
    expect(f.github.labelsOf(9873)).not.toContain("state:needs-help");
  });

  it("draft で欠けていれば Ready にせず、draft のまま頭を替える。何度も付かなければ人待ち、付けば解けて Ready にする", async () => {
    const f = await Factory.create("live");
    await approvable(f, 9877);
    await review(f, 9877, NAMES);
    await implemented(f, 9876);
    const pull = behind(f, 9876, 1);
    await review(f, 9876, REST);
    for (let n = 1; n <= GATE_RETRY_TELL + 1; n++) {
      if (n > 1) pull.emptySha = HEAD(9876, n);
      expect(pull.draft, `${n} 回めの前`).toBe(true);
      await later(f, 9876, Math.max(gateRetryMs(n - 1), GATE_MISSING_MS));
      expect(pull.sha, `${n} 回め`).toBe(HEAD(9876, n));
      gates(f, pull.sha, REST);
      await poke(f, 9876);
      await f.settle();
    }
    expect(updates(f), "遅れていた 1 回めだけ取り込む").toHaveLength(1);
    expect(await f.planOf(9876)).toMatchObject({ phase: "human-wait", wait: "gate-missing" });
    expect(pull.draft).toBe(true);
    gates(f, pull.sha, NAMES);
    await later(f, 9876, 1000);
    expect(await f.planOf(9876)).toMatchObject({ phase: "approve-wait", wait: null });
    expect(pull.draft).toBe(false);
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
