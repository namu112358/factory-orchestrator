/**
 * 指揮の決め方の流れ（係の PR の状態と、本物で見つかった残り）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clearRecords, count, Factory, MIN } from "./support/factory.ts";
import {
  approvable,
  checks,
  fires,
  GO,
  implemented,
  label,
  labelWrites,
  openPull,
  poke,
  pullOf,
  SHA,
} from "./support/plan-flow.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("係の回の後の state:working（Issue #147）を plan で流す", () => {
  it("係の PR がマージされ、Issue が開いたまま → 人待ち pr-merged で next:implement と state:working を 1 度だけ外し、起動しない。人が解いて合図を付け直したら新しいまとまり", async () => {
    const f = await Factory.create("live");
    await approvable(f, 9501);
    expect(f.github.labelsOf(9501)).toContain("state:working");
    const labelActions = () =>
      count("SELECT COUNT(*) AS n FROM director_actions WHERE issue = 9501 AND type = 'label'");
    const before = await labelActions();
    const pull = pullOf(f, 9501);
    if (pull) {
      pull.state = "closed";
      pull.mergedAt = new Date().toISOString();
    }
    await poke(f, 9501);
    await f.settle();
    // まず人待ち pr-merged で知らせる
    expect(await f.planOf(9501)).toMatchObject({ phase: "human-wait", wait: "pr-merged" });
    expect(f.github.labelsOf(9501)).toEqual(["state:needs-help"]);
    // ラベルの書き込みは 1 度（state:needs-help を付け、next:implement と state:working を外す）
    expect(await labelActions()).toBe(before + 1);
    const written = labelWrites(f, 9501).length;
    // その後の見直しでも、書かない・起動しない
    await poke(f, 9501);
    await f.cron();
    await f.settle();
    expect(await labelActions()).toBe(before + 1);
    expect(labelWrites(f, 9501)).toHaveLength(written);
    expect(f.fire.fired, "起動は最初の実装の 1 回だけ").toBe(1);
    // 人が state:needs-help を外した → 解いて、仕事のまとまりを終える（出し直さない・起動しない）
    await label(f, 9501, []);
    await f.settle();
    expect(await f.planOf(9501)).toMatchObject({ phase: "human-driven" });
    expect(f.fire.fired).toBe(1);
    // 人が着手の合図を付け直した → 新しいまとまりとして実装を起動する
    await label(f, 9501, GO);
    await f.settle();
    expect(await f.planOf(9501)).toMatchObject({ turn: "ai", run: 2, job: "implement" });
    expect(f.fire.fired).toBe(2);
  });

  it("台帳に回の無い Issue に、人が state:working を付けた → 人が進めている。ラベルを書かない", async () => {
    const f = await Factory.create("live");
    await label(f, 9502, ["state:working"]);
    await f.settle();
    expect(await f.planOf(9502)).toMatchObject({ phase: "human-driven" });
    expect(labelWrites(f, 9502)).toHaveLength(0);
    expect(f.github.labelsOf(9502)).toEqual(["state:working"]);
  });
});

describe("土台と衝突した係の PR（Issue #237）を plan で流す", () => {
  /** 見直しで GitHub を読んだ回数（見直しの記録 plan_shadow の api_calls の和） */
  const reads = (issue: number) =>
    count(
      "SELECT COALESCE(SUM(api_calls), 0) AS n FROM plan_shadow WHERE issue = ? AND engine = 'plan'",
      issue,
    );

  it("Approve 待ちの PR が土台と衝突した → 直しの回を起動する。直しが土台を取り込んで送り、通ると Approve 待ちに戻る", async () => {
    const f = await Factory.create("live");
    await approvable(f, 9701);
    // 土台が進んで衝突した（頭の commit も、チェックの合否も前のまま）
    const pull = pullOf(f, 9701);
    if (pull) {
      pull.mergeable = false;
      pull.mergeableState = "dirty";
    }
    await poke(f, 9701);
    await f.settle();
    expect(await f.planOf(9701)).toMatchObject({ turn: "ai", run: 2, job: "fix" });
    expect(fires(f, 9701)).toHaveLength(2);
    const fix = await f.claim(9701, 2, "session-9701-fix");
    expect(fix).toMatchObject({ claimed: true, job: "fix" });
    await f.settle();
    // 直しが土台を取り込んで送った（新しい頭。衝突は解けた）→ チェックがまだ → レビュー待ち
    const merged = SHA(97012);
    if (pull) {
      pull.sha = merged;
      pull.mergeable = true;
      pull.mergeableState = "clean";
    }
    checks(f, merged, "pending");
    expect(await f.done(9701, 2, "fixed", fix.token as string)).toBe(200);
    await f.settle();
    expect(await f.planOf(9701)).toMatchObject({ phase: "review-wait" });
    // 通った → Approve 待ちに戻る。起動は 2 回のまま
    checks(f, merged, "success");
    await poke(f, 9701);
    await f.settle();
    expect(await f.planOf(9701)).toMatchObject({ phase: "approve-wait" });
    expect(fires(f, 9701)).toHaveLength(2);
  });

  it("衝突した PR で CI が起動されず check が無い（Pullfrog だけ通った）→ レビュー待ちで止めず、直しの回を起動する", async () => {
    const f = await Factory.create("live");
    await implemented(f, 9705);
    // 本物の形: 頭の commit に pullfrog-approval だけが success で付き、check の check run が 1 つも無い
    f.github.checks.set(SHA(9705), [
      {
        name: "pullfrog-approval",
        status: "completed",
        conclusion: "success",
        app: { slug: "pullfrog" },
      },
    ]);
    const pull = pullOf(f, 9705);
    if (pull) {
      pull.mergeable = false;
      pull.mergeableState = "dirty";
    }
    const before = await reads(9705);
    await poke(f, 9705);
    await f.settle();
    expect(await f.planOf(9705)).toMatchObject({ turn: "ai", run: 2, job: "fix" });
    expect(fires(f, 9705)).toHaveLength(2);
    expect((await reads(9705)) - before, "CI のチェックが無いので、衝突を 1 回足して読む").toBe(5);
    const fix = await f.claim(9705, 2, "session-9705-fix");
    expect(fix).toMatchObject({ claimed: true, job: "fix" });
  });

  it("GitHub が計算中（mergeable が null・unknown）の間は起動しない。次の見直しで衝突と読めたら起動する", async () => {
    const f = await Factory.create("live");
    await approvable(f, 9702);
    const pull = pullOf(f, 9702);
    if (pull) {
      pull.mergeable = null;
      pull.mergeableState = "unknown";
    }
    await poke(f, 9702);
    await f.settle();
    expect(await f.planOf(9702)).toMatchObject({ phase: "approve-wait" });
    expect(fires(f, 9702)).toHaveLength(1);
    if (pull) {
      pull.mergeable = false;
      pull.mergeableState = "dirty";
    }
    await poke(f, 9702);
    await f.settle();
    expect(await f.planOf(9702)).toMatchObject({ turn: "ai", job: "fix" });
    expect(fires(f, 9702)).toHaveLength(2);
  });

  it("人が進めている PR（係の回が無い）が衝突しても、起動しない・人待ちにしない", async () => {
    const f = await Factory.create("live");
    f.github.labels.set(9703, new Set(["next:human"]));
    openPull(f, 9703, SHA(9703), false);
    checks(f, SHA(9703), "success");
    const pull = pullOf(f, 9703);
    if (pull) {
      pull.mergeable = false;
      pull.mergeableState = "dirty";
    }
    await poke(f, 9703);
    await f.settle();
    expect(await f.planOf(9703)).toMatchObject({ phase: "human-driven", wait: null });
    expect(fires(f, 9703)).toHaveLength(0);
    expect(labelWrites(f, 9703)).toHaveLength(0);
  });

  it("読む回数: CI が流れている途中・落ちた PR では衝突を読まない（今までどおり 4 回）。通った PR と CI のチェックが無い PR でだけ、PR 1 つの答えを 1 回足して読む", async () => {
    const f = await Factory.create("live");
    await implemented(f, 9704);
    const step = async (ci: "pending" | "failure" | "success", review = ci) => {
      checks(f, SHA(9704), ci, review);
      const before = await reads(9704);
      await poke(f, 9704);
      await f.settle();
      return (await reads(9704)) - before;
    };
    f.github.checks.set(SHA(9704), []);
    {
      const before = await reads(9704);
      await poke(f, 9704);
      await f.settle();
      expect((await reads(9704)) - before, "CI のチェックが無い（衝突なら CI は動かない）").toBe(5);
      expect(await f.planOf(9704)).toMatchObject({ phase: "review-wait" });
    }
    expect(await step("pending"), "まだ").toBe(4);
    expect(await step("success", "pending"), "片方だけ通った").toBe(4);
    expect(await step("success"), "両方が通った（衝突）").toBe(5);
    expect(await f.planOf(9704)).toMatchObject({ phase: "approve-wait" });
    expect(await step("failure", "success"), "落ちた").toBe(4);
    expect(await f.planOf(9704)).toMatchObject({ job: "fix" });
  });
});

describe("閉じて開き直した係の PR（Issue #225）を plan で流す", () => {
  it("チェックが通った PR を閉じると人待ち pr-closed。開き直すと、同じ頭のまま Approve 待ちに戻る（列には merge-queue.yml が出し直す）", async () => {
    const f = await Factory.create("live");
    await approvable(f, 9801);
    const pull = pullOf(f, 9801);
    if (!pull) throw new Error("PR がありません");
    pull.state = "closed";
    await poke(f, 9801);
    await f.settle();
    expect(await f.planOf(9801)).toMatchObject({ phase: "human-wait", wait: "pr-closed" });
    vi.setSystemTime(Date.now() + 10 * MIN);
    pull.state = "open";
    await poke(f, 9801);
    await f.settle();
    expect(await f.planOf(9801)).toMatchObject({ phase: "approve-wait" });
    expect(f.github.labelsOf(9801)).not.toContain("state:needs-help");
    expect(fires(f, 9801)).toHaveLength(1);
  });
});
