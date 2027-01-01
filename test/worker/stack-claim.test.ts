/**
 * 積む相手（下の層）のある実装の回の `/claim` と、台帳の列。積む相手を入れるのは別の Issue なので、台帳に直接書く。鍵と値はすべて作り物。
 */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { initPlanTables, loadLedger, saveLedger } from "../../src/director/plan-store.ts";
import { handleClaim } from "../../src/dispatch/routine.ts";
import { Factory } from "./support/factory.ts";
import { GO, label } from "./support/plan-flow.ts";
import { clearRecords } from "./support/records.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

const LOWER = { issue: 6, pr: 60, branch: "claude/issue-6" };

/** 積む相手を、起動した回に書く */
const putBelow = (f: Factory, issue: number) =>
  runInDurableObject(f.stub, (_instance, { storage }) => {
    const ledger = loadLedger(storage.sql, issue);
    saveLedger(storage.sql, {
      ...ledger,
      runs: ledger.runs.map((r) => ({ ...r, below: LOWER })),
    });
  });

async function ask(f: Factory, issue: number) {
  const request = new Request("https://worker.example/claim", {
    method: "POST",
    headers: { authorization: `Bearer ${env.ROUTINE_CLAIM_KEY}` },
    body: JSON.stringify({ issue, run: 1, session_id: "session_a" }),
  });
  const answer = await handleClaim(request, f.workerEnv());
  return answer.json<{ claimed: boolean; base: string; token: string }>();
}

async function fired(issue: number, stacked = true) {
  const f = await Factory.create("live");
  await label(f, issue, GO);
  await f.settle();
  if (stacked) await putBelow(f, issue);
  return f;
}

describe("積む相手のある回の /claim", () => {
  it("base は下の層のブランチ。同じセッションの呼び直しでも同じで、下の PR が閉じていれば既定のブランチ", async () => {
    const f = await fired(5101);
    expect(await ask(f, 5101)).toMatchObject({ claimed: true, base: LOWER.branch });
    expect(await ask(f, 5101)).toMatchObject({ claimed: true, base: LOWER.branch });
    await runInDurableObject(f.stub, (_instance, { storage }) => {
      storage.sql.exec("INSERT INTO pulls (pr, issue, open) VALUES (?, ?, 0)", LOWER.pr, 6);
    });
    expect(await ask(f, 5101)).toMatchObject({ claimed: true, base: "main" });
  });

  it("実装でない回は、積む相手が書かれていても、既定のブランチ", async () => {
    const f = await fired(5103);
    await runInDurableObject(f.stub, (_instance, { storage }) => {
      storage.sql.exec("UPDATE plan_runs SET job = 'fix' WHERE issue = 5103");
    });
    expect(await ask(f, 5103)).toMatchObject({ claimed: true, base: "main" });
  });

  it("積む相手が無ければ、既定のブランチ", async () => {
    expect(await ask(await fired(5102, false), 5102)).toMatchObject({ base: "main" });
  });
});

describe("plan_runs の積む相手の列", () => {
  it("前の版の表に列を足すと、前の行は積む相手なしで読め、書いた積む相手とつないだ結果は次の保存の後も残る", async () => {
    const f = await fired(5141, false);
    await runInDurableObject(f.stub, (_instance, { storage: { sql } }) => {
      for (const column of ["below_issue", "below_pr", "below_branch", "stack_linked"])
        sql.exec(`ALTER TABLE plan_runs DROP COLUMN ${column}`);
      initPlanTables(sql);
      initPlanTables(sql);
      const before = loadLedger(sql, 5141);
      expect(before.runs[0]).not.toHaveProperty("below");
      expect(before.runs[0]).not.toHaveProperty("stackLinked");
      for (const linked of [true, false]) {
        const runs = before.runs.map((r) => ({ ...r, below: LOWER, stackLinked: linked }));
        saveLedger(sql, { ...before, runs });
        saveLedger(sql, loadLedger(sql, 5141));
        expect(loadLedger(sql, 5141)).toStrictEqual({ ...before, runs });
      }
    });
  });
});
