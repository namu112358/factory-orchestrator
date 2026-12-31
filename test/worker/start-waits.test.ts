/**
 * 毎時の突き合わせが起動した回と、起動の前の待ち（queries/start-waits.sql）
 */
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import startWaits from "../../queries/start-waits.sql?raw";
import { clearQueryTables, MIN, nextId, run } from "./support/queries.ts";

clearQueryTables();

const REPOSITORY = "owner/repo";
/** 問い合わせは、今から 14 日の内の起動だけを数える */
const START = Math.floor(Date.now() / MIN) * MIN - 600 * MIN;
const at = (minutes: number) => START + minutes * MIN;
const utc = (minutes: number) => new Date(at(minutes)).toISOString().slice(0, 19).replace("T", " ");
const DAY = 24 * 60;

const [byJob = "", reconciled = "", waits = ""] = startWaits
  .replaceAll(/^--.*$/gmu, "")
  .split(";")
  .filter((s) => s.trim() !== "");

type Row = { cause?: string; job?: string | null; fire?: string; next?: number };

/** 見直しの行。job は起動する仕事（待ちの行で null は着手の止め）、fire は起動した仕事 */
const review = (issue: number, minute: number, phase: string, o: Row = {}) =>
  env.DB.prepare(
    `INSERT INTO plan_shadow
       (repository, id, issue, at, cause, outcome, api_calls, phase, job, actions, next_at, engine)
     VALUES (?, ?, ?, ?, ?, 'ok', 1, ?, ?, ?, ?, 'plan')`,
  ).bind(
    REPOSITORY,
    nextId(),
    issue,
    at(minute),
    o.cause ?? "webhook",
    phase,
    o.job === undefined ? (o.fire ?? null) : o.job,
    JSON.stringify(o.fire === undefined ? [] : [{ type: "fire", issue, job: o.fire }]),
    o.next === undefined ? null : at(o.next),
  );

/** ms: 待ちの分数。無ければ、待ちの行が無い起動が 1 回 */
const waitRow = (issue: number, startedBy: string, reason: string | null, ms: number[]) => ({
  repository: REPOSITORY,
  issue,
  started_by: startedBy,
  reason,
  waits: ms.length,
  median_ms: ms.length === 0 ? null : (ms.reduce((a, b) => a + b, 0) / ms.length) * MIN,
  total_ms: ms.length === 0 ? null : ms.reduce((a, b) => a + b, 0) * MIN,
  no_wait: ms.length === 0 ? 1 : 0,
});

describe("問い合わせ: 起動の前の待ちと、突き合わせが起動した回", () => {
  it("突き合わせが起動した回と、ほかの出来事が起動した回を分け、起動しなかった突き合わせは数えない", async () => {
    await env.DB.batch([
      review(1, 0, "implement-wait", { job: "implement", next: 90 }),
      review(1, 10, "implement-wait", { cause: "reconcile", fire: "implement" }),
      review(2, 0, "implement-wait", { job: "implement" }),
      review(2, 20, "implement-wait", { cause: "gate", fire: "implement" }),
      review(3, 0, "refine-wait", { cause: "reconcile", job: "refine" }),
      review(3, 5, "refine-wait", { cause: "reconcile", job: "refine" }),
      review(4, 0, "fix-wait", { cause: "reconcile", fire: "fix" }),
      review(5, 0, "review-wait", { cause: "deadline", fire: "rereview" }),
    ]);
    expect(await run(byJob)).toEqual([
      { job: "fix", fires: 1, reconcile_fires: 1 },
      { job: "implement", fires: 2, reconcile_fires: 1 },
      { job: "rereview", fires: 1, reconcile_fires: 0 },
    ]);
    expect(await run(reconciled)).toEqual([
      {
        repository: REPOSITORY,
        issue: 4,
        at_utc: utc(0),
        job: "fix",
        prev_cause: null,
        prev_at_utc: null,
        prev_next_at_utc: null,
      },
      {
        repository: REPOSITORY,
        issue: 1,
        at_utc: utc(10),
        job: "implement",
        prev_cause: "webhook",
        prev_at_utc: utc(0),
        prev_next_at_utc: utc(90),
      },
    ]);
    expect(await run(waits)).toEqual([
      waitRow(1, "reconcile", "分からない", [10]),
      waitRow(2, "other", "分からない", [20]),
    ]);
  });

  it("待ちの理由は、記録から分かる分だけ名前を付け、混ざれば「分からない」にする", async () => {
    await env.DB.batch([
      review(1, 0, "implement-wait"),
      review(1, 10, "implement-wait"),
      review(1, 30, "implement-wait", { fire: "implement" }),
      review(2, 0, "implement-wait", { job: "implement" }),
      // 枠を待った後に起動の口の残りを待っても、記録には最後の合図しか残らない
      review(2, 200, "implement-wait", { cause: "fire-budget", fire: "implement" }),
      review(3, 0, "refine-wait", { job: "refine" }),
      review(3, 10, "refine-wait", { cause: "auto-pick", fire: "refine" }),
      review(4, 0, "implement-wait"),
      review(4, 10, "implement-wait", { job: "implement" }),
      review(4, 15, "implement-wait", { cause: "gate", fire: "implement" }),
    ]);
    // 起動した見直し自体の job は、待ちの理由に数えない
    expect(await run(waits)).toEqual([
      waitRow(1, "other", "着手の止め", [30]),
      waitRow(2, "other", "分からない", [200]),
      waitRow(3, "other", "分からない", [10]),
      waitRow(4, "other", "分からない", [15]),
    ]);
  });

  it("同じ Issue の 2 回の待ちは別々に測り、待ちの行が無い起動は時間に混ぜない", async () => {
    await env.DB.batch([
      review(1, 0, "implement-wait", { job: "implement" }),
      review(1, 10, "implement-wait", { fire: "implement" }),
      // 起動の直後も待ちのまま（起動に失敗した）
      review(1, 100, "implement-wait", { job: "implement" }),
      review(1, 130, "implement-wait", { fire: "implement" }),
      review(1, 140, "implementing"),
      // 出し直し（直前は待ちでない）
      review(1, 200, "implementing", { fire: "implement" }),
      // 同じ見直しで待ちに入って起動した
      review(2, 0, "refine-wait", { fire: "refine" }),
    ]);
    expect(await run(waits)).toEqual([
      waitRow(1, "other", null, []),
      waitRow(1, "other", "分からない", [10, 30]),
      waitRow(2, "other", null, []),
    ]);
  });

  it("期間より前の起動は数えず、期間より前に始まった待ちと直前の見直しは拾う", async () => {
    await env.DB.batch([
      review(1, -20 * DAY, "implement-wait", { job: "implement" }),
      review(1, -19 * DAY, "implement-wait", { cause: "reconcile", fire: "implement" }),
      review(2, -15 * DAY, "implement-wait", { job: "implement" }),
      review(2, 0, "implement-wait", { cause: "reconcile", fire: "implement" }),
    ]);
    expect(await run(byJob)).toEqual([{ job: "implement", fires: 1, reconcile_fires: 1 }]);
    expect(await run(reconciled)).toMatchObject([{ issue: 2, prev_at_utc: utc(-15 * DAY) }]);
    expect(await run(waits)).toEqual([waitRow(2, "reconcile", "分からない", [15 * DAY])]);
  });
});
