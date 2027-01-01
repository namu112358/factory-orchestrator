/**
 * オーケストレーターの決め方の流れ（土台との衝突だけの直しの間隔。Issue #1835）。
 */
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Director } from "../../src/director/director.ts";
import { initPlanTables, loadLedger, saveLedger } from "../../src/director/plan-store.ts";
import { CONFLICT_FIX_GAP_MS, MAX_FIXES } from "../../src/flow/core/rules.ts";
import { Factory } from "./support/factory.ts";
import { MIN } from "./support/inputs.ts";
import { approvable, checks, fires, implemented, poke, pullOf, SHA } from "./support/plan-flow.ts";
import { clearRecords, count } from "./support/records.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

type Scene = { f: Factory; issue: number };

const pullIn = ({ f, issue }: Scene) => {
  const pull = pullOf(f, issue);
  if (!pull) throw new Error("PR が無い");
  return pull;
};

/** 土台が進んで衝突した */
const collide = (scene: Scene) =>
  Object.assign(pullIn(scene), { mergeable: false, mergeableState: "dirty" });

const see = async ({ f, issue }: Scene) => {
  await poke(f, issue);
  await f.settle();
  return await f.planOf(issue);
};

/** 衝突の直しの回が、土台を取り込んで送り、検査が通ったところ */
const solve = async (scene: Scene, run: number) => {
  const { f, issue } = scene;
  const fix = await f.claim(issue, run, `session-${issue}-${run}`);
  expect(fix).toMatchObject({ claimed: true, job: "fix" });
  const sha = SHA(issue * 10 + run);
  Object.assign(pullIn(scene), { mergeable: true, mergeableState: "clean", sha });
  checks(f, sha, "success");
  expect(await f.done(issue, run, "fixed", fix.token as string)).toBe(200);
  await f.settle();
  expect(await f.planOf(issue)).toMatchObject({ phase: "approve-wait" });
};

describe("土台との衝突だけの直しの間を空ける（Issue #1835）を plan で流す", () => {
  it("上限の回数を超えて衝突しても、1 時間に 1 回ずつ起動し続ける。待つ間は枠を空け、人に知らせない", async () => {
    const f = await Factory.create("live");
    const scene: Scene = { f, issue: 9721 };
    await approvable(f, 9721);
    collide(scene);
    await see(scene);
    const rounds = MAX_FIXES + 1;
    for (let n = 1; n <= rounds; n++) {
      const run = n + 1;
      expect(await f.planOf(9721), `${n} 回め`).toMatchObject({ turn: "ai", run });
      const askedAt = await runInDurableObject(
        f.stub,
        (_instance: Director, state) =>
          loadLedger(state.storage.sql, 9721).runs.at(-1)?.requestedAt ?? 0,
      );
      await solve(scene, run);
      if (n === rounds) break;
      // 1 時間たたずに、何度も衝突した
      collide(scene);
      for (let again = 0; again < 2; again++) {
        await f.advance(10 * MIN);
        expect(await see(scene)).toMatchObject({
          phase: "fix-wait",
          wait: null,
          job: null,
          turn: "outside",
          nextAt: askedAt + CONFLICT_FIX_GAP_MS,
          slot: null,
        });
      }
      expect(fires(f, 9721)).toHaveLength(run);
      expect(f.github.labelsOf(9721)).toEqual(["next:implement", "state:working"]);
      // 合図が無くても、その時刻に起きて 1 回だけ起動する
      await f.advance(askedAt + CONFLICT_FIX_GAP_MS - Date.now() - MIN);
      await f.settle();
      expect(fires(f, 9721)).toHaveLength(run);
      await f.advance(2 * MIN);
      await f.settle();
      expect(fires(f, 9721)).toHaveLength(run + 1);
    }
    expect(
      await count(
        "SELECT COUNT(*) AS n FROM plan_shadow WHERE issue = 9721 AND (phase = 'human-wait' OR job = 'reassess')",
      ),
    ).toBe(0);
    expect(
      await count(
        "SELECT COUNT(*) AS n FROM turn_transitions WHERE issue = 9721 AND to_turn = 'human'",
      ),
    ).toBe(0);
  });

  it("待つ間は Approve 待ちに数えず、検査が落ちたら 1 時間を待たずに直しを起動する", async () => {
    const f = await Factory.create("live");
    const scene: Scene = { f, issue: 9722 };
    await approvable(f, 9722);
    collide(scene);
    await see(scene);
    await solve(scene, 2);
    const approving = () =>
      count("SELECT COUNT(*) AS n FROM approval_waits WHERE issue = 9722 AND left_at IS NULL");
    expect(await approving()).toBe(1);
    const pull = collide(scene);
    expect(await see(scene)).toMatchObject({ phase: "fix-wait", job: null });
    expect(await approving()).toBe(0);
    checks(f, pull.sha, "failure", "success");
    expect(await see(scene)).toMatchObject({ turn: "ai", run: 3, job: "fix" });
  });

  it("前の版の plan_runs に列を足し、前の行は印なし（理由が分からない）で読む", async () => {
    const f = await Factory.create("live");
    await implemented(f, 9723);
    await runInDurableObject(f.stub, (_instance: Director, state) => {
      const { sql } = state.storage;
      expect(loadLedger(sql, 9723).runs.map((r) => r.conflictOnly)).toEqual([false]);
      sql.exec("ALTER TABLE plan_runs DROP COLUMN conflict_only");
      initPlanTables(sql);
      initPlanTables(sql);
      const before = loadLedger(sql, 9723);
      expect(before.runs.map((r) => r.conflictOnly)).toEqual([undefined]);
      saveLedger(sql, before);
      expect(loadLedger(sql, 9723)).toStrictEqual(before);
      const marked = { ...before, runs: before.runs.map((r) => ({ ...r, conflictOnly: true })) };
      saveLedger(sql, marked);
      expect(loadLedger(sql, 9723)).toEqual(marked);
    });
  });

  it("前の版の plan_runs に、頼んだ後に PR が通った印の列を足し、印を残して読む（Issue #2207）", async () => {
    const f = await Factory.create("live");
    await implemented(f, 9724);
    await runInDurableObject(f.stub, (_instance: Director, state) => {
      const { sql } = state.storage;
      sql.exec("ALTER TABLE plan_runs DROP COLUMN passed_since");
      initPlanTables(sql);
      initPlanTables(sql);
      const before = loadLedger(sql, 9724);
      expect(before.runs.map((r) => r.passedSince)).toEqual([undefined]);
      saveLedger(sql, before);
      expect(loadLedger(sql, 9724)).toStrictEqual(before);
      const marked = { ...before, runs: before.runs.map((r) => ({ ...r, passedSince: true })) };
      saveLedger(sql, marked);
      expect(loadLedger(sql, 9724)).toStrictEqual(marked);
    });
  });
});
