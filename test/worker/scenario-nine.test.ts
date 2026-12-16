/**
 * 2026-12-16 に本物で流した複雑な流れ（9 件を同時に合図 → 枠 3 つで待ちの列 → 人の操作・PR・CI・リファインメントが重なる）を、
 * 1 本の通しのテストに固定する（Issue #194）。受け口から指揮・キュー・/claim・/done・偽の GitHub まで通す。
 *
 * 段は 1 段に 1 件、順に起こす。段ごとに、次の不変条件を確かめる（`invariants`）。
 * - 作業中（AI の番と、Approve 待ちでない外の番）の件数が 3 以下
 * - 偽の /fire の呼び出し記録で、同じ (Issue, 回) の組への起動が 2 度無い（出し直し・直しの回は別の回なので数えない）
 * - 1 つの Issue に、動いている（終わっていない）回が 2 つ無い
 *
 * 待ちの順は、今のコードの振る舞いをそのまま確かめる（直しの待ちが先、ほかは待ちに入った時刻の順。Issue #253。
 * 待ちのまま仕事が替わった Issue は、元の順を保つ）。
 * 値はすべて作り物。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clearRecords, Factory, rows } from "./support/factory.ts";
import { checks, GO, openPull, poke, pullOf, SHA } from "./support/plan-flow.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

/** 9 件の Issue の番号（I(1)〜I(9)） */
const I = (n: number) => 19400 + n;
const ISSUES = [1, 2, 3, 4, 5, 6, 7, 8, 9].map(I);
const LIMIT = 3;

/** 偽の /fire が受けた起動の (Issue, 回) */
const firedRuns = (f: Factory) =>
  f.fire.calls.map((c) => {
    const text = JSON.parse((c.body as { text: string }).text) as { issue: number; run: number };
    return `${text.issue}:${text.run}`;
  });

describe("9 件を同時に流した本物の流れ（Issue #194）", () => {
  it("枠 3 つの待ちの列に、人の止め・出し直し・引き取り・PR の閉じと開き直し・合図の付け直し・CI の失敗・リファインメントの問いが重なっても、作業中は 3 を超えず、同じ回を 2 度起動せず、最後は全部が終わる", async () => {
    const f = await Factory.create("live");
    f.extraVars = { WIP_LIMIT_TOTAL: String(LIMIT) };
    /** 取った回の合言葉（`<Issue>:<回>` → 合言葉） */
    const tokens = new Map<string, string>();

    const snapshot = async () =>
      (await f.stub.planSnapshot()).filter((s) => ISSUES.includes(s.issue));
    const busy = async () =>
      (await snapshot())
        .filter((s) => s.turn === "ai" || (s.turn === "outside" && s.phase !== "approve-wait"))
        .map((s) => s.issue)
        .toSorted();
    const plan = (n: number) => f.planOf(I(n));
    const firesOf = (n: number) => firedRuns(f).filter((r) => r.startsWith(`${I(n)}:`));

    /** 段ごとの不変条件 */
    const invariants = async (stage: string) => {
      expect((await busy()).length, `${stage}: 作業中は ${LIMIT} 以下`).toBeLessThanOrEqual(LIMIT);
      const fired = firedRuns(f);
      expect(fired.length, `${stage}: 同じ (Issue, 回) を 2 度起動しない`).toBe(
        new Set(fired).size,
      );
      const live = await rows<{ issue: number; n: number }>(
        "SELECT issue, COUNT(*) AS n FROM runs WHERE end_kind IS NULL GROUP BY issue HAVING n > 1",
      );
      expect(live, `${stage}: 1 つの Issue に動いている回は 1 つまで`).toEqual([]);
    };

    /** 見直しを流し、起動された回を Routine の代わりに取って、不変条件を確かめる */
    const step = async (stage: string) => {
      await f.settle();
      for (const s of await snapshot()) {
        if (s.turn !== "ai" || s.run === null) continue;
        const key = `${s.issue}:${s.run}`;
        if (tokens.has(key)) continue;
        const claim = await f.claim(s.issue, s.run, `session-${key}`);
        expect(claim, `${stage}: ${key} を取れた`).toMatchObject({ claimed: true });
        tokens.set(key, claim.token as string);
      }
      await f.settle();
      await invariants(stage);
    };

    /** 今動いている回を、その終わり方で終える */
    const done = async (n: number, outcome: string) => {
      const run = (await plan(n))?.run;
      expect(run, `I(${n}) に動いている回がある`).not.toBeNull();
      const token = tokens.get(`${I(n)}:${run}`);
      expect(token, `I(${n}) の回 ${run} を取っている`).toBeDefined();
      expect(await f.done(I(n), run as number, outcome, token as string)).toBe(200);
    };

    /** 実装の回が PR を作って終える（レビュー待ち） */
    const prCreated = async (n: number) => {
      if (!pullOf(f, I(n))) openPull(f, I(n), SHA(I(n)));
      await done(n, "pr-created");
      await step(`I(${n}) の PR`);
      expect(await plan(n)).toMatchObject({ phase: "review-wait", turn: "outside" });
    };

    /** 頭の commit で CI と Pullfrog が通る（Approve 待ち。枠が空く） */
    const passed = async (n: number) => {
      checks(f, pullOf(f, I(n))?.sha as string, "success");
      await poke(f, I(n));
      await step(`I(${n}) が通った`);
      expect(await plan(n)).toMatchObject({ phase: "approve-wait" });
      expect(pullOf(f, I(n))?.draft, `I(${n}) を Ready にした`).toBe(false);
    };

    /** Mergify がマージし、Issue が閉じる（終わり） */
    const merged = async (n: number) => {
      const pull = pullOf(f, I(n));
      if (!pull) throw new Error(`I(${n}) の PR がありません`);
      pull.state = "closed";
      pull.mergedAt = new Date(f.now).toISOString();
      f.github.close(I(n));
      await poke(f, I(n));
      await step(`I(${n}) のマージ`);
      expect(await plan(n)).toMatchObject({ phase: "done", turn: "done" });
    };

    /** 実装の回を、PR → 通る まで流す */
    const implemented = async (n: number) => {
      await prCreated(n);
      await passed(n);
    };

    const startedRun = async (n: number, run: number, job: string) => {
      expect(await plan(n)).toMatchObject({ turn: "ai", run });
      expect(tokens.has(`${I(n)}:${run}`), `I(${n}) の回 ${run} を起動して取った`).toBe(true);
      expect(await rows("SELECT job FROM runs WHERE issue = ? AND run = ?", I(n), run)).toEqual([
        { job },
      ]);
    };
    const waiting = async (n: number, phase: string, job: string) => {
      expect(await plan(n)).toMatchObject({ phase, job, turn: "waiting", run: null });
    };

    // ---- 始まり: 9 件に着手の合図を同時に付ける → 3 件が作業中・6 件が待ち ----
    for (const issue of ISSUES) f.github.labels.set(issue, new Set(GO));
    for (const issue of ISSUES) await poke(f, issue);
    await step("始まり");
    expect(await busy()).toEqual([I(1), I(2), I(3)]);
    for (const n of [1, 2, 3]) await startedRun(n, 1, "implement");
    for (const n of [4, 5, 6, 7, 8, 9]) await waiting(n, "implement-wait", "implement");
    expect(f.fire.fired).toBe(3);

    // ---- 段 1: 動いている回を人が止める（作業中の I(1) に needs:help） ----
    f.github.addLabel(I(1), "needs:help");
    await poke(f, I(1));
    await step("段 1");
    expect(await plan(1)).toMatchObject({ phase: "human-wait", wait: "human", run: null });
    expect(await f.stub.owner([`session-${I(1)}:1`]), "止めた回のセッションは降りる").toBe("stale");
    // 空いた枠に、待ちの先頭（I(4)）が入る
    await startedRun(4, 1, "implement");
    expect(await busy()).toEqual([I(2), I(3), I(4)]);

    // ---- 段 2: 外して出し直す（needs:help を外す）。同じ仕事（実装）の待ちに入る ----
    // 待ちに入った時刻の順なので、列の後ろに並ぶ（新しい回は、枠が空いて順が来たときに起動する。下の「順に流す」で確かめる）
    f.github.removeLabel(I(1), "needs:help");
    await poke(f, I(1));
    await step("段 2");
    await waiting(1, "implement-wait", "implement");
    expect(f.github.labelsOf(I(1))).not.toContain("needs:help");
    expect(firesOf(1)).toEqual([`${I(1)}:1`]);

    // ---- 段 3: 人が引き取る（作業中の I(2) に implement:interactive） ----
    f.github.addLabel(I(2), "implement:interactive");
    await poke(f, I(2));
    await step("段 3");
    expect(await plan(2)).toMatchObject({ phase: "human-driven", turn: "human", run: null });
    expect(await rows("SELECT end_kind FROM runs WHERE issue = ? AND run = 1", I(2))).toEqual([
      { end_kind: "superseded" },
    ]);
    await startedRun(5, 1, "implement");
    expect(await busy()).toEqual([I(3), I(4), I(5)]);

    // ---- 段 4: 自動に戻す（implement:interactive を外し、implement:auto と status:ready がある形） ----
    // 段 2 と同じく、実装の待ちとして列の後ろに並ぶ
    f.github.labels.set(I(2), new Set(GO));
    await poke(f, I(2));
    await step("段 4");
    await waiting(2, "implement-wait", "implement");
    expect(firesOf(2)).toEqual([`${I(2)}:1`]);

    // ---- 段 5: PR を閉じて開き直す（I(3)。Approve 待ちの係の PR） ----
    await prCreated(3);
    // レビュー待ちは枠を使うので、待ちの I(6) はまだ起動しない
    await waiting(6, "implement-wait", "implement");
    await passed(3);
    await startedRun(6, 1, "implement");
    expect(await busy()).toEqual([I(4), I(5), I(6)]);
    const pull3 = pullOf(f, I(3));
    if (!pull3) throw new Error("I(3) の PR がありません");
    pull3.state = "closed";
    await poke(f, I(3));
    await step("段 5（閉じた）");
    expect(await plan(3)).toMatchObject({ phase: "human-wait", wait: "pr-closed" });
    expect(f.github.labelsOf(I(3))).toContain("needs:help");
    pull3.state = "open";
    await poke(f, I(3));
    await step("段 5（開き直した）");
    // 頭の commit は通ったままなので、Approve 待ちに戻る（枠は使わない）。人待ちを解いて needs:help を外す
    expect(await plan(3)).toMatchObject({ phase: "approve-wait", wait: null });
    expect(f.github.labelsOf(I(3))).not.toContain("needs:help");
    expect(firesOf(3)).toEqual([`${I(3)}:1`]);
    expect(await busy()).toEqual([I(4), I(5), I(6)]);

    // ---- 段 6: 待ちの間に合図を外して付け直す（枠待ちの I(7) の status:ready） ----
    f.github.removeLabel(I(7), "status:ready");
    await poke(f, I(7));
    await step("段 6（外した）");
    expect(await plan(7)).toMatchObject({ phase: "human-driven", turn: "human", run: null });
    f.github.addLabel(I(7), "status:ready");
    await poke(f, I(7));
    await step("段 6（付け直した）");
    // 待ちに戻る。待ちに入った時刻の順なので、元の順（I(8) の前）ではなく、列の後ろ（I(2) の後ろ）に並ぶ
    await waiting(7, "implement-wait", "implement");
    expect(firesOf(7)).toEqual([]);

    // ---- 段 7: CI が落ちる（I(4) の PR）→ 直しの待ち ----
    await prCreated(4);
    checks(f, SHA(I(4)), "failure", "success");
    await poke(f, I(4));
    await step("段 7（CI の失敗）");
    // 直しの待ちも関門の前に並ぶが、先に待っていた実装より先に通る（Issue #253）。I(4) が空けた枠には、I(4) の直しが入る
    await startedRun(4, 2, "fix");
    await waiting(8, "implement-wait", "implement");
    expect(await busy()).toEqual([I(4), I(5), I(6)]);

    // ---- 段 8: リファインメントに回す（枠待ちの I(9) を、人が refine だけにする）→ リファインメントの待ち ----
    // 待ちのまま仕事が替わったので、待ちに入った時刻（始まり）を保ち、列の先頭に残る
    f.github.labels.set(I(9), new Set(["refine"]));
    await poke(f, I(9));
    await step("段 8（refine）");
    await waiting(9, "refine-wait", "refine");

    // ---- 順に流す: 枠が空くたびに、待ちの順（I(8) → I(9) の refine → I(1) → I(2) → I(7)）に起動する ----
    await merged(3);
    await implemented(5);
    await startedRun(8, 1, "implement");
    await merged(5);
    await implemented(6);
    await startedRun(9, 1, "refine");
    await merged(6);

    // 段 8 の続き: リファインメントの問い（blocked → needs:answer）。人待ちは枠を使わないので、段 2 の I(1) が新しい回で入る
    await done(9, "blocked");
    await step("段 8（問い）");
    expect(await plan(9)).toMatchObject({ phase: "human-wait", wait: "answer" });
    expect(f.github.labelsOf(I(9))).toContain("needs:answer");
    await startedRun(1, 2, "implement");
    expect(firesOf(1)).toEqual([`${I(1)}:1`, `${I(1)}:2`]);
    // 人が答えて needs:answer を外す → もう一度リファインメントの待ち（今度は列の後ろ）
    f.github.removeLabel(I(9), "needs:answer");
    await poke(f, I(9));
    await step("段 8（答えた）");
    await waiting(9, "refine-wait", "refine");
    expect(await busy()).toEqual([I(1), I(4), I(8)]);

    // 段 7 の続き: 直しの回が新しい頭の commit を置いて fixed → 通る。空いた枠に段 4 の I(2) が新しい回で入る
    const pull4 = pullOf(f, I(4));
    if (!pull4) throw new Error("I(4) の PR がありません");
    pull4.sha = SHA(I(4) + 1000);
    await done(4, "fixed");
    await step("段 7（fixed）");
    expect(await plan(4)).toMatchObject({ phase: "review-wait" });
    await passed(4);
    await startedRun(2, 2, "implement");
    expect(firesOf(2)).toEqual([`${I(2)}:1`, `${I(2)}:2`]);
    await merged(4);
    expect(firesOf(4)).toEqual([`${I(4)}:1`, `${I(4)}:2`]);

    // 段 6 の I(7) が入る
    await implemented(8);
    await startedRun(7, 1, "implement");
    await merged(8);

    // 段 8 の続き: I(9) のリファインメントの 2 回め
    await implemented(1);
    await startedRun(9, 2, "refine");
    await merged(1);
    await done(9, "refined");
    await step("段 8（refined）");
    // 係が implement:auto を書き足す。status:ready は人が付けるまで待つ（足りないものの人待ち。枠は使わない）
    expect(await plan(9)).toMatchObject({ phase: "human-wait", wait: "missing" });
    expect(f.github.labelsOf(I(9))).toEqual(["implement:auto"]);

    await implemented(2);
    await merged(2);
    await implemented(7);
    await merged(7);

    // 段 8 の続き: 人が status:ready を付ける → 実装
    f.github.addLabel(I(9), "status:ready");
    await poke(f, I(9));
    await step("段 8（実装）");
    await startedRun(9, 3, "implement");
    await implemented(9);
    await merged(9);
    expect(firesOf(9)).toEqual([`${I(9)}:1`, `${I(9)}:2`, `${I(9)}:3`]);

    // ---- 終わり: 9 件すべてが終わり（PR がマージされ、Issue が閉じた） ----
    for (const issue of ISSUES) {
      expect(await f.planOf(issue), `${issue} は終わり`).toMatchObject({
        phase: "done",
        turn: "done",
        run: null,
      });
      expect(f.github.closed.has(issue), `${issue} は閉じた`).toBe(true);
    }
    expect(await busy()).toEqual([]);
    // 起動は、9 件の最初の回 + 出し直し（I(1)・I(2)）+ 直し（I(4)）+ リファインメントの 2 回めと実装（I(9)）
    expect(f.fire.fired).toBe(9 + 2 + 1 + 2);
    expect(f.fireQueue).toHaveLength(0);
  });
});
