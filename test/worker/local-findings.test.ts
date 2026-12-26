/**
 * push の前に手元で突き返された記録（PR のコメント）を、D1 の local_findings に写す。
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import localFindings from "../../queries/local-findings.sql?raw";
import { clearRecords, Factory, MIN, rows } from "./support/factory.ts";

const CLONE = "0b6f3c1e-8a55-4c8e-9d3a-2f1f6f0f7a11";

/** フックの書く形（本物の commentBody との一致は test/core/findings.test.ts） */
const one = (label: string, verdict: string, at: string, output: string) =>
  `<details><summary>${label}・${verdict}・15abe61・${at}</summary>\n\n\`\`\`text\n${output}\n\`\`\`\n\n</details>`;

const LINT = one("検査（lint）", "突き返し", "2026-12-20T10:00:00.000Z", "a.ts:1 警告");
const REVIEW = one("レビュー（prereview）", "突き返し", "2026-12-21T10:00:00.000Z", "差し戻し");
const PASS = one("レビュー（prereview）", "合格", "2026-12-21T11:00:00.000Z", "合格");

const comment = (
  details: string[],
  o: { pr?: number; clone?: string; association?: string; login?: string; action?: string } = {},
) => ({
  event: "issue_comment",
  payload: {
    action: o.action ?? "created",
    issue: { number: o.pr ?? 9101, pull_request: { url: "x" }, labels: [] },
    comment: {
      id: 1,
      body: [`<!-- push-check-findings clone=${o.clone ?? CLONE} -->\n### 記録`, ...details].join(
        "\n\n",
      ),
      author_association: o.association ?? "OWNER",
      user: { login: o.login ?? "someone", type: "User" },
      created_at: "2026-12-21T12:00:00Z",
    },
    sender: { login: o.login ?? "someone" },
  },
});

const stored = () =>
  rows<{ pr: number; kind: string; name: string; verdict: string; output: string }>(
    "SELECT pr, kind, name, verdict, output FROM local_findings ORDER BY at",
  );

const lintRow = { pr: 9101, kind: "check", name: "lint", verdict: "stop", output: "a.ts:1 警告" };

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("手元の指摘を D1 に写す", () => {
  it("書き直しで増えた分だけを足し、もうある行は重ねない", async () => {
    const f = await Factory.create("live");
    expect((await f.webhook(comment([LINT]))).status).toBe(200);
    expect(await stored()).toEqual([lintRow]);

    await f.webhook(comment([LINT, REVIEW, PASS], { action: "edited" }));
    const review = { pr: 9101, kind: "review", name: "prereview" };
    expect(await stored()).toEqual([
      lintRow,
      { ...review, verdict: "stop", output: "差し戻し" },
      { ...review, verdict: "pass", output: "合格" },
    ]);
  });

  it("書き込みの権限の無い人・聞けなかった人のコメントは写さず、権限を確かめられた人の分は写す", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const f = await Factory.create("live");
    f.github.permissions.set("hidden-member", "write");
    f.github.permissions.set("stranger", "read");
    f.github.permissionFailures.set("unasked", 403);
    await f.webhook(comment([LINT], { association: "NONE", login: "stranger" }));
    await f.webhook(comment([LINT], { association: "NONE", login: "unasked" }));
    expect(await stored()).toEqual([]);
    await f.webhook(comment([LINT], { association: "NONE", login: "hidden-member" }));
    expect(await stored()).toEqual([lintRow]);
  });

  it("D1 に書けなければオーケストレーターの送り待ちに積み、戻ったら書く", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const f = await Factory.create("live");
    f.workerDbDown = true;
    expect((await f.webhook(comment([LINT]))).status).toBe(200);
    expect(await stored()).toEqual([]);
    f.workerDbDown = false;
    await f.advance(MIN);
    expect(await stored()).toEqual([lintRow]);
  });

  it("local-findings.sql: 週（月曜始まり）と段ごとに、突き返し・合格・PR の数を出す", async () => {
    const f = await Factory.create("live");
    await f.webhook(comment([LINT, REVIEW, PASS]));
    await f.webhook(comment([REVIEW], { pr: 9102 }));
    const { results } = await env.DB.prepare(localFindings).all();
    const review = { kind: "review", name: "prereview" };
    expect(results).toMatchObject([
      // 2026-12-20 は日曜、2026-12-21 は月曜
      { week: "2026-12-21", ...review, stops: 2, passes: 1, prs: 2 },
      { week: "2026-12-14", kind: "check", name: "lint", stops: 1, passes: 0, prs: 1 },
    ]);
  });
});
