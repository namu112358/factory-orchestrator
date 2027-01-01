/** 積む相手（下の層）のある実装の回を作る。積む相手を入れるのは別の Issue なので、台帳に直接書く。値はすべて作り物。 */
import { runInDurableObject } from "cloudflare:test";

import type { RunRow } from "../../../src/director/core/plan.ts";
import { loadLedger, saveLedger } from "../../../src/director/plan-store.ts";
import type { Factory } from "./factory.ts";

export const LOWER = { issue: 6, pr: 60, branch: "claude/issue-6" };

/** 積む相手を、起動した回に書く */
export const putBelow = (f: Factory, issue: number) =>
  runInDurableObject(f.stub, (_instance, { storage }) => {
    const ledger = loadLedger(storage.sql, issue);
    saveLedger(storage.sql, {
      ...ledger,
      runs: ledger.runs.map((r) => ({ ...r, below: LOWER })),
    });
  });

/** 台帳の、いちばん新しい回の行 */
export const lastRunRow = (f: Factory, issue: number): Promise<RunRow | undefined> =>
  runInDurableObject(f.stub, (_instance, { storage }) =>
    loadLedger(storage.sql, issue).runs.at(-1),
  );
