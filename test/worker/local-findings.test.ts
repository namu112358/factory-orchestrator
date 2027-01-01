/**
 * 手元の記録（PR のコメント）を、D1 の local_findings・local_checks・local_activities に写す。
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import localChecks from "../../queries/local-checks.sql?raw";
import localFindings from "../../queries/local-findings.sql?raw";
import { Factory } from "./support/factory.ts";
import { MIN } from "./support/inputs.ts";
import { clearRecords, rows } from "./support/records.ts";

const CLONE = "0b6f3c1e-8a55-4c8e-9d3a-2f1f6f0f7a11";

/** フックの書く形（本物の commentBody との一致は test/core/findings.test.ts） */
const one = ({
  label,
  verdict,
  at,
  output,
}: Record<"label" | "verdict" | "at" | "output", string>) =>
  `<details><summary>${label}・${verdict}・15abe61・${at}</summary>\n\n\`\`\`text\n${output}\n\`\`\`\n\n</details>`;

const LINT = one({
  label: "検査（lint）",
  verdict: "突き返し",
  at: "2026-12-20T10:00:00.000Z",
  output: "a.ts:1 警告",
});
const REVIEW = one({
  label: "レビュー（prereview）",
  verdict: "突き返し",
  at: "2026-12-21T10:00:00.000Z",
  output: "差し戻し",
});
const SELF = one({
  label: "レビュー（self-review）",
  verdict: "突き返し",
  at: "2026-12-21T10:30:00.000Z",
  output: "self-review: start=2026-12-21T10:20:00.000Z",
});
const PASS = one({
  label: "レビュー（prereview）",
  verdict: "合格",
  at: "2026-12-21T11:00:00.000Z",
  output: "合格",
});

const time = ({
  name,
  verdict,
  seconds,
  at,
}: Record<"name" | "verdict" | "seconds" | "at", string>) =>
  `| ${name} | ${verdict} | ${seconds} | 15abe61 | ${at} |`;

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

  it("自己レビューの行を、レビュー役の行と別の名前で写し、local-findings.sql の数を変えない", async () => {
    const f = await Factory.create("live");
    await f.webhook(comment([REVIEW, PASS]));
    const before = (await env.DB.prepare(localFindings).all()).results;
    expect(before).toHaveLength(1);
    await f.webhook(comment([REVIEW, PASS, SELF], { action: "edited" }));
    expect((await stored()).map(({ name, verdict }) => [name, verdict])).toEqual([
      ["prereview", "stop"],
      ["self-review", "stop"],
      ["prereview", "pass"],
    ]);
    expect((await env.DB.prepare(localFindings).all()).results).toEqual(before);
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

  it("検査の時間だけのコメントも写して重ねず、local-checks.sql で週と検査ごとに出す", async () => {
    const f = await Factory.create("live");
    const first = [
      time({ name: "typecheck", verdict: "合格", seconds: "10.0", at: "2026-12-21T10:00:00.000Z" }),
      time({ name: "lint", verdict: "突き返し", seconds: "20.5", at: "2026-12-21T10:00:30.000Z" }),
    ];
    await f.webhook(comment([first.join("\n")]));
    const again = time({
      name: "lint",
      verdict: "合格",
      seconds: "39.5",
      at: "2026-12-21T10:05:00.000Z",
    });
    await f.webhook(comment([[...first, again].join("\n")], { action: "edited" }));
    expect(await stored()).toEqual([]);
    const { results } = await env.DB.prepare(localChecks).all();
    const week = "2026-12-21";
    expect(results).toMatchObject([
      { week, name: "lint", runs: 2, stops: 1, avg_seconds: 30, max_seconds: 39.5, minutes: 1 },
      { week, name: "typecheck", runs: 1, stops: 0, avg_seconds: 10, minutes: 0.2 },
    ]);
  });

  describe("役とコマンドの種類", () => {
    type Activity = Record<"kind" | "word" | "id", string>;
    const table = (...activities: Activity[]) =>
      [
        "| 種別 | 語 | ID |",
        "| --- | --- | --- |",
        ...activities.map(({ kind, word, id }) => `| ${kind} | ${word} | ${id} |`),
      ].join("\n");
    const activities = () =>
      rows("SELECT repository, pr, clone, kind, id, word FROM local_activities ORDER BY kind, id");
    const VERIFY = { kind: "agent", word: "verify", id: "a0b1c2" };
    const TEST = { kind: "bash", word: "test", id: "toolu_01A" };
    const GIT = { kind: "bash", word: "git", id: "toolu_02B" };
    const row = (activity: Activity) => ({
      repository: "owner/repo",
      pr: 9101,
      clone: CLONE,
      ...activity,
    });

    it("この表だけのコメントも写し、一覧に無い語と形の合わない ID の行は残さない", async () => {
      const f = await Factory.create("live");
      const bad = [
        { kind: "bash", word: "rm", id: "toolu_03C" },
        { kind: "bash", word: "test", id: "/home/me/secret" },
      ];
      expect((await f.webhook(comment([table(VERIFY, TEST, ...bad)]))).status).toBe(200);
      expect(await activities()).toEqual([row(VERIFY), row(TEST)]);
      expect(await stored()).toEqual([]);
    });

    it("書き直しや別の PR から同じ ID が届いても重ねず、最初の行を残す", async () => {
      const f = await Factory.create("live");
      await f.webhook(comment([table(VERIFY, TEST)]));
      await f.webhook(comment([table(VERIFY, TEST)], { action: "edited" }));
      await f.webhook(comment([table(VERIFY, TEST, GIT)], { action: "edited" }));
      await f.webhook(comment([table(TEST)], { pr: 9102 }));
      expect(await activities()).toEqual([row(VERIFY), row(TEST), row(GIT)]);
    });

    it("書き込みの権限を確かめられない人のコメントは写さない", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const f = await Factory.create("live");
      f.github.permissions.set("stranger", "read");
      f.github.permissionFailures.set("unasked", 403);
      await f.webhook(comment([table(TEST)], { association: "NONE", login: "stranger" }));
      await f.webhook(comment([table(TEST)], { association: "NONE", login: "unasked" }));
      expect(await activities()).toEqual([]);
    });
  });
});
