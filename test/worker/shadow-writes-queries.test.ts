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
      o.type === "label" ? JSON.stringify(["state:working"]) : null,
      o.type === "label" ? JSON.stringify(["state:needs-help"]) : null,
      o.type === "ready" ? 7 : null,
      o.type === "ready" ? "abc" : null,
      o.shadow ?? 1,
      o.at,
      o.at,
    );
  it("director_actions の影の行を、時刻の順に 1 行ずつ引く", async () => {
    await env.DB.batch([
      directorAction({ issue: 1, type: "fire", at: 10 }),
      directorAction({ issue: 1, type: "label", at: 10 }),
      directorAction({ issue: 2, type: "ready", at: 30 }),
      // live で送った行は引かない
      directorAction({ issue: 3, type: "fire", at: 5, shadow: 0 }),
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
        reason: "plan:implement-wait",
      },
      {
        repository: "owner/a",
        issue: 1,
        at: 10,
        kind: "label",
        job: null,
        run: null,
        label_add: '["state:working"]',
        label_remove: '["state:needs-help"]',
        pr: null,
        sha: null,
        reason: "plan:implement-wait",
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
        reason: "plan:implement-wait",
      },
    ]);
  });

  it("scope をリポジトリの名前に替えると、そのリポジトリの行だけを引く", async () => {
    await env.DB.batch([
      directorAction({ repository: "owner/a", issue: 1, type: "fire", at: 10 }),
      directorAction({ repository: "owner/b", issue: 1, type: "fire", at: 11 }),
    ]);
    const scoped = shadowWrites.replace("VALUES ('*')", "VALUES ('owner/b')");
    expect(scoped).not.toBe(shadowWrites);
    expect(
      (await run<{ repository: string; kind: string }>(scoped)).map((r) => [r.repository, r.kind]),
    ).toEqual([["owner/b", "fire"]]);
  });

  it("span の since・until で、時間帯を絞れる", async () => {
    await env.DB.batch([
      directorAction({ issue: 1, type: "fire", at: 10 }),
      directorAction({ issue: 1, type: "fire", at: 20 }),
      directorAction({ issue: 1, type: "fire", at: 31 }),
    ]);
    const spanned = shadowWrites.replace("VALUES (0, 9223372036854775807)", "VALUES (15, 31)");
    expect(spanned).not.toBe(shadowWrites);
    expect((await run<{ at: number; kind: string }>(spanned)).map((r) => [r.at, r.kind])).toEqual([
      [20, "fire"],
    ]);
  });
});
