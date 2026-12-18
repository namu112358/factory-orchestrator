import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import shadowWrites from "../../queries/shadow-writes.sql?raw";
import { clearQueryTables, run, nextId } from "./support/queries";

clearQueryTables();

describe("queries/shadow-writes.sql（Issue #286）", () => {
  const directorAction = (o: {
    repository?: string;
    issue: number;
    type: "fire" | "label" | "ready";
    at: number;
    shadow?: 0 | 1;
  }) =>
    env.DB.prepare(
      `INSERT INTO director_actions
         (repository, id, issue, type, run, job, label_add, label_remove, pr, sha, shadow, reason, at, processed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'plan:implement-wait', ?, ?)`,
    ).bind(
      o.repository ?? "owner/a",
      nextId(),
      o.issue,
      o.type,
      o.type === "fire" ? 1 : null,
      o.type === "fire" ? "implement" : null,
      o.type === "label" ? JSON.stringify(["status:in-progress"]) : null,
      o.type === "label" ? JSON.stringify(["needs:help"]) : null,
      o.type === "ready" ? 7 : null,
      o.type === "ready" ? "abc" : null,
      o.shadow ?? 1,
      o.at,
      o.at,
    );
  const review = (o: {
    repository?: string;
    issue: number;
    at: number;
    actions: unknown[] | null;
    engine?: string;
  }) =>
    env.DB.prepare(
      `INSERT INTO plan_shadow (id, repository, issue, at, cause, outcome, api_calls, phase, wait, engine, actions)
       VALUES (?, ?, ?, ?, 'event', 'ok', 1, 'implement-wait', NULL, ?, ?)`,
    ).bind(
      nextId(),
      o.repository ?? "owner/a",
      o.issue,
      o.at,
      o.engine ?? "plan",
      o.actions === null ? null : JSON.stringify(o.actions),
    );

  it("director_actions の影の行と、plan_shadow のステータスの書き込みを、時刻の順に 1 行ずつ引く", async () => {
    await env.DB.batch([
      directorAction({ issue: 1, type: "fire", at: 10 }),
      directorAction({ issue: 1, type: "label", at: 10 }),
      directorAction({ issue: 2, type: "ready", at: 30 }),
      // live で送った行は引かない
      directorAction({ issue: 3, type: "fire", at: 5, shadow: 0 }),
      review({
        issue: 1,
        at: 20,
        actions: [
          { type: "fire", issue: 1, run: 1, job: "implement", pr: null, sha: null },
          { type: "labels", issue: 1, add: ["status:in-progress"], remove: [] },
          { type: "status", issue: 1, name: "In progress", category: "in-progress" },
        ],
      }),
      // ステータスの無い見直し・読めなかった見直し（actions が NULL）・plan 以外の記録は、行を出さない
      review({ issue: 2, at: 25, actions: [{ type: "close", issue: 2 }] }),
      review({ issue: 2, at: 26, actions: null }),
      review({
        issue: 2,
        at: 27,
        engine: "shadow",
        actions: [{ type: "status", issue: 2, name: "Done", category: "done" }],
      }),
    ]);

    expect(await run(shadowWrites)).toEqual([
      {
        repository: "owner/a",
        issue: 1,
        at: 10,
        kind: "fire",
        job: "implement",
        run: 1,
        label_add: null,
        label_remove: null,
        pr: null,
        sha: null,
        status_name: null,
        reason: "plan:implement-wait",
        source: "director_actions",
      },
      {
        repository: "owner/a",
        issue: 1,
        at: 10,
        kind: "label",
        job: null,
        run: null,
        label_add: '["status:in-progress"]',
        label_remove: '["needs:help"]',
        pr: null,
        sha: null,
        status_name: null,
        reason: "plan:implement-wait",
        source: "director_actions",
      },
      {
        repository: "owner/a",
        issue: 1,
        at: 20,
        kind: "status",
        job: null,
        run: null,
        label_add: null,
        label_remove: null,
        pr: null,
        sha: null,
        status_name: "In progress",
        reason: "event",
        source: "plan_shadow",
      },
      {
        repository: "owner/a",
        issue: 2,
        at: 30,
        kind: "ready",
        job: null,
        run: null,
        label_add: null,
        label_remove: null,
        pr: 7,
        sha: "abc",
        status_name: null,
        reason: "plan:implement-wait",
        source: "director_actions",
      },
    ]);
  });

  it("scope をリポジトリの名前に替えると、そのリポジトリの行だけを引く", async () => {
    await env.DB.batch([
      directorAction({ repository: "owner/a", issue: 1, type: "fire", at: 10 }),
      directorAction({ repository: "owner/b", issue: 1, type: "fire", at: 11 }),
      review({
        repository: "owner/b",
        issue: 1,
        at: 12,
        actions: [{ type: "status", issue: 1, name: "Todo", category: "todo" }],
      }),
    ]);
    const scoped = shadowWrites.replace("VALUES ('*')", "VALUES ('owner/b')");
    expect(scoped).not.toBe(shadowWrites);
    expect(
      (await run<{ repository: string; kind: string }>(scoped)).map((r) => [r.repository, r.kind]),
    ).toEqual([
      ["owner/b", "fire"],
      ["owner/b", "status"],
    ]);
  });

  it("span の since・until で、時間帯を絞れる", async () => {
    await env.DB.batch([
      directorAction({ issue: 1, type: "fire", at: 10 }),
      directorAction({ issue: 1, type: "fire", at: 20 }),
      review({
        issue: 1,
        at: 30,
        actions: [{ type: "status", issue: 1, name: "Todo", category: "todo" }],
      }),
    ]);
    const spanned = shadowWrites.replace("VALUES (0, 9223372036854775807)", "VALUES (15, 31)");
    expect(spanned).not.toBe(shadowWrites);
    expect((await run<{ at: number; kind: string }>(spanned)).map((r) => [r.at, r.kind])).toEqual([
      [20, "fire"],
      [30, "status"],
    ]);
  });
});
