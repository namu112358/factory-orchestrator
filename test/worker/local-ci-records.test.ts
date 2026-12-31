/**
 * Local CI の記録（PR のコメント）を、D1 の local_ci_checks に写す。
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Factory } from "./support/factory.ts";
import { MIN } from "./support/inputs.ts";
import { clearRecords, rows } from "./support/records.ts";

const CLONE = "0b6f3c1e-8a55-4c8e-9d3a-2f1f6f0f7a11";
const HEAD = "15abe61776fb7651148cdd48a2d766b6a0902377";
const BASE = "312beae7a0c1f0d9b8e7c6a5f4e3d2c1b0a99887";
const AT = "2026-12-31T04:00:00.000Z";

const LINT = {
  id: "lint",
  verdict: "pass",
  reasons: [],
  ms: 20_512,
  tools: [{ name: "node", version: "26.15.1" }],
  jobs: ["check-static", "check | 名前"],
};
const TESTS = {
  id: "test",
  verdict: "void",
  reasons: ["tool", "no-base"],
  ms: 3,
  tools: [{ name: "node", version: null }],
  jobs: [],
};
const RUN = { head: HEAD, base: BASE, at: AT, complete: true, checks: [LINT, TESTS] };

type Options = { pr?: number; association?: string; login?: string };

const comment = (runs: object[], o: Options = {}) => ({
  event: "issue_comment",
  payload: {
    action: "edited",
    issue: { number: o.pr ?? 9201, pull_request: { url: "x" }, labels: [] },
    comment: {
      id: 1,
      body: [
        `<!-- local-ci-record clone=${CLONE} -->`,
        "### 記録",
        "```json",
        ...runs.map((run) => JSON.stringify(run)),
        "```",
      ].join("\n"),
      author_association: o.association ?? "OWNER",
      user: { login: o.login ?? "someone", type: "User" },
      created_at: "2026-12-31T04:01:00Z",
    },
    sender: { login: o.login ?? "someone" },
  },
});

const stored = () =>
  rows<{ pr: number; check_id: string }>(
    `SELECT repository, head, check_id, at, clone, pr, base, complete, verdict, reasons,
       duration_ms, tools, jobs
     FROM local_ci_checks ORDER BY at, check_id`,
  );

const of = (run: { at: string }) => ({
  repository: "owner/repo",
  head: HEAD,
  at: Date.parse(run.at),
  clone: CLONE,
  pr: 9201,
  base: BASE,
  complete: 1,
});
const lintRow = {
  ...of(RUN),
  check_id: "lint",
  verdict: "pass",
  reasons: "[]",
  duration_ms: 20_512,
  tools: '[{"name":"node","version":"26.15.1"}]',
  jobs: '["check-static","check | 名前"]',
};
const testRow = {
  ...of(RUN),
  check_id: "test",
  verdict: "void",
  reasons: '["tool","no-base"]',
  duration_ms: 3,
  tools: '[{"name":"node","version":null}]',
  jobs: "[]",
};

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Local CI の記録を D1 に写す", () => {
  it("1 回の 1 検査を 1 行にし、書き直しや別の PR から同じ回が届いても重ねず、流し直した回は足す", async () => {
    const f = await Factory.create("live");
    expect((await f.webhook(comment([RUN]))).status).toBe(200);
    expect(await stored()).toEqual([lintRow, testRow]);

    await f.webhook(comment([RUN]));
    await f.webhook(comment([RUN], { pr: 9202 }));
    expect(await stored()).toEqual([lintRow, testRow]);

    const again = {
      ...RUN,
      base: null,
      complete: false,
      at: "2026-12-31T05:00:00.000Z",
      checks: [{ ...LINT, verdict: "fail" }],
    };
    await f.webhook(comment([again, RUN]));
    expect(await stored()).toEqual([
      lintRow,
      testRow,
      { ...lintRow, ...of(again), base: null, complete: 0, verdict: "fail" },
    ]);
    expect(await rows("SELECT * FROM local_checks"), "今ある集計は変えない").toEqual([]);
  });

  it("書き込みの権限を確かめられない人のコメントは写さず、確かめられた人の分は写す", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const f = await Factory.create("live");
    f.github.permissions.set("hidden-member", "write");
    f.github.permissions.set("stranger", "read");
    f.github.permissionFailures.set("unasked", 403);
    await f.webhook(comment([RUN], { association: "NONE", login: "stranger" }));
    await f.webhook(comment([RUN], { association: "NONE", login: "unasked" }));
    expect(await stored()).toEqual([]);
    await f.webhook(comment([RUN], { association: "NONE", login: "hidden-member" }));
    expect(await stored()).toEqual([lintRow, testRow]);
  });

  it("形の合わない回だけのコメントは写さず、捨てた数をログに出す", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const f = await Factory.create("live");
    expect((await f.webhook(comment([{ ...RUN, head: "15abe61" }]))).status).toBe(200);
    expect(await stored()).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("捨てました"), 1, expect.anything());
  });

  it("表がまだ無い間も、ほかの出来事を受け、表ができたら写す", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const f = await Factory.create("live");
    await env.DB.prepare("ALTER TABLE local_ci_checks RENAME TO not_yet").run();
    try {
      expect((await f.webhook(comment([RUN]))).status).toBe(200);
      const check = "| lint | 合格 | 1.0 | 15abe61 | 2026-12-31T04:00:00.000Z |";
      const other = comment([]);
      other.payload.comment.body = `<!-- push-check-findings clone=${CLONE} -->\n${check}`;
      expect((await f.webhook(other)).status).toBe(200);
      expect(await rows("SELECT name FROM local_checks")).toEqual([{ name: "lint" }]);
    } finally {
      await env.DB.prepare("ALTER TABLE not_yet RENAME TO local_ci_checks").run();
    }
    await f.advance(MIN);
    expect(await stored()).toEqual([lintRow, testRow]);
  });
});
