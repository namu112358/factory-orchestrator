/** 指摘の記録（src/reconcile/findings.ts）。読み分けは test/core/finding.test.ts が確かめる */
import { env } from "cloudflare:workers";
import { afterEach, expect, it } from "vitest";

import repeatedFindings from "../../queries/repeated-findings.sql?raw";
import { keepFindings, MAX_READS } from "../../src/reconcile/findings.ts";
import { run } from "./support/queries.ts";

const NOW = Date.parse("2026-12-20T00:00:00Z");
const DAY = 86_400_000;
const REPOSITORY = "owner/repo";
const given = { ...env, GITHUB_READ_TOKEN: "test-token-not-real", GITHUB_REPOSITORY: REPOSITORY };
const TABLES = ["findings", "finding_reads", "check_results", "reviews", "pull_requests"];

afterEach(async () => {
  await env.DB.batch(TABLES.map((table) => env.DB.prepare(`DELETE FROM ${table}`)));
});

type Answers = Record<string, unknown>;

/** 道ごとの答え。数字だけなら、その状態で断る */
function outside(answers: Answers) {
  const asked: string[] = [];
  const fetcher = ((input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const path = url.pathname.replace(`/repos/${REPOSITORY}`, "");
    asked.push(path);
    const answer = answers[path] ?? [];
    return Promise.resolve(
      typeof answer === "number" ? Response.json({}, { status: answer }) : Response.json(answer),
    );
  }) as typeof fetch;
  return { asked, fetcher };
}

const failedCheck = (id: number, at = NOW - DAY, app = "github-actions") =>
  env.DB.prepare(
    `INSERT INTO check_results (repository, id, pr, sha, name, app_slug, conclusion, completed_at)
     VALUES (?, ?, 7, 'c', 'check', ?, 'failure', ?)`,
  ).bind(REPOSITORY, id, app, at);

const mergedPull = (pr: number) =>
  env.DB.prepare("INSERT INTO pull_requests (repository, pr, merged_at) VALUES (?, ?, ?)").bind(
    REPOSITORY,
    pr,
    NOW - DAY,
  );

const annotation = { path: "src/a.ts", annotation_level: "failure", title: "Fallow: x" };
const saved = () =>
  run("SELECT source, id, tool, kind, path, sha, answer FROM findings ORDER BY source, id");

const COMMENTS = "/pulls/comments";
const SONAR = "/api/issues/search";
const comment = {
  id: 1,
  path: "src/b.ts",
  original_commit_id: "o",
  body: "種類: テスト不足",
  user: { login: "pullfrog[bot]" },
  html_url: "https://github.com/owner/repo/pull/7#discussion_r1",
  pull_request_url: "https://api.github.com/repos/owner/repo/pulls/7",
  created_at: "2026-12-19T00:00:00Z",
  updated_at: "2026-12-19T00:00:00Z",
};

it("4 つの出どころから足し、チェック・レビュー・PR は 2 度読まない", async () => {
  await env.DB.batch([
    failedCheck(5),
    env.DB.prepare(
      `INSERT INTO reviews (repository, id, pr, reviewer_kind, sha, nonblocking_count, submitted_at)
       VALUES (?, 9, 7, 'pullfrog', 'r', 1, ?)`,
    ).bind(REPOSITORY, NOW - DAY),
    mergedPull(7),
    failedCheck(6, NOW - DAY, "sonarqubecloud"),
  ]);
  const { asked, fetcher } = outside({
    "/check-runs/5/annotations": [annotation],
    [COMMENTS]: [comment],
    "/pulls/7/reviews/9": { body: "### Non-blocking\n- 項目。種類: 好み" },
    [SONAR]: {
      issues: [
        {
          key: "K",
          rule: "typescript:S1",
          component: "owner_repo:src/c.ts",
          creationDate: "2026-12-19T00:00:00+0000",
        },
      ],
    },
  });
  await keepFindings(given, NOW, fetcher);
  expect(await saved()).toEqual([
    {
      source: "ci",
      id: "5:0",
      tool: "fallow",
      kind: "x",
      path: "src/a.ts",
      sha: "c",
      answer: null,
    },
    {
      source: "comment",
      id: "1",
      tool: "pullfrog",
      kind: "テスト不足",
      path: "src/b.ts",
      sha: "o",
      answer: null,
    },
    {
      source: "review",
      id: "9:0",
      tool: "pullfrog",
      kind: "好み",
      path: null,
      sha: "r",
      answer: null,
    },
    {
      source: "sonar",
      id: "K",
      tool: "sonarqube",
      kind: "typescript:S1",
      path: "src/c.ts",
      sha: null,
      answer: null,
    },
  ]);
  asked.length = 0;
  await keepFindings(given, NOW, fetcher);
  expect(asked).toEqual([COMMENTS]);
  expect(await saved()).toHaveLength(4);
});

it("後から付いた返事を、指摘の答えにする。誤検知は、続きの返事で消さない", async () => {
  await keepFindings(given, NOW, outside({ [COMMENTS]: [comment] }).fetcher);
  const reply = (id: number, body: string, updated_at: string) => ({
    ...comment,
    id,
    in_reply_to_id: 1,
    body,
    user: { login: "someone" },
    updated_at,
  });
  const first = reply(2, "誤検知です。", "2026-12-19T01:00:00Z");
  const second = reply(3, "説明を足しました。", "2026-12-19T02:00:00Z");
  for (const added of [first, second]) {
    await keepFindings(given, NOW, outside({ [COMMENTS]: [added] }).fetcher);
    expect(await saved()).toMatchObject([{ id: "1", answer: "false-positive" }]);
  }
});

it("読めない出どころがあっても、ほかは残し、次の回でもう一度読む", async () => {
  await failedCheck(5).run();
  const path = "/check-runs/5/annotations";
  await expect(
    keepFindings(given, NOW, outside({ [path]: 500, [COMMENTS]: [comment] }).fetcher),
  ).rejects.toThrow("読めない出どころ");
  expect(await saved()).toMatchObject([{ source: "comment" }]);
  await keepFindings(given, NOW, outside({ [path]: [annotation] }).fetcher);
  expect(await saved()).toMatchObject([{ source: "ci" }, { source: "comment" }]);
});

it("1 つが読めなくても、同じ出どころの残りを読む", async () => {
  await env.DB.batch([failedCheck(5, NOW - 1), failedCheck(6, NOW - 2)]);
  const { fetcher } = outside({
    "/check-runs/5/annotations": 500,
    "/check-runs/6/annotations": [annotation],
  });
  await expect(keepFindings(given, NOW, fetcher)).rejects.toThrow("読めない出どころ");
  expect(await saved()).toMatchObject([{ id: "6:0" }]);
});

it("レート制限に当たったら、残りを読まずに止め、次の回でもう一度読む", async () => {
  await env.DB.batch([failedCheck(5, NOW - 1), failedCheck(6, NOW - 2)]);
  const path = "/check-runs/5/annotations";
  const limited = outside({ [path]: 429 });
  await expect(keepFindings(given, NOW, limited.fetcher)).rejects.toThrow("読めない出どころ");
  expect(limited.asked).toEqual([path]);
  await keepFindings(given, NOW, outside({ [path]: [annotation] }).fetcher);
  expect(await saved()).toMatchObject([{ id: "5:0" }]);
});

it("もう無いチェックと、鍵が無いと読めない SonarQube Cloud は、読み直し続けない", async () => {
  await env.DB.batch([failedCheck(5), mergedPull(7), failedCheck(6, NOW - DAY, "sonarqubecloud")]);
  const { asked, fetcher } = outside({ "/check-runs/5/annotations": 404, [SONAR]: 403 });
  await keepFindings(given, NOW, fetcher);
  asked.length = 0;
  await keepFindings(given, NOW, fetcher);
  expect(asked).toEqual([COMMENTS]);
});

it("SonarQube Cloud を使っていない PR と、30 日より前のチェックは聞かない", async () => {
  await env.DB.batch([mergedPull(7), failedCheck(5, NOW - 31 * DAY)]);
  const { asked, fetcher } = outside({});
  await keepFindings(given, NOW, fetcher);
  expect(asked).toEqual([COMMENTS]);
});

it("1 回に読む数を抑え、残りは次の回に読む", async () => {
  const all = MAX_READS + 1;
  await env.DB.batch(Array.from({ length: all }, (_, i) => failedCheck(i + 1)));
  const { asked, fetcher } = outside({});
  await keepFindings(given, NOW, fetcher);
  expect(asked).toHaveLength(MAX_READS + 1);
  await keepFindings(given, NOW, fetcher);
  expect(new Set(asked.filter((path) => path.startsWith("/check-runs/"))).size).toBe(all);
});

it("外への呼び出しを使い切っても、失敗にしない", async () => {
  await failedCheck(5).run();
  const spent = (() =>
    Promise.reject(
      new Error("Too many subrequests by single Worker invocation."),
    )) as unknown as typeof fetch;
  await keepFindings(given, NOW, spent);
  expect(await saved()).toEqual([]);
});

it("repeated-findings.sql: 直近 30 日に 3 つ以上の PR で出た種類だけを、前の 30 日と並べる", async () => {
  const now = Date.now();
  let seq = 0;
  const finding = (
    kind: string | null,
    pr: number | null,
    days: number,
    answer: string | null = null,
  ) =>
    env.DB.prepare(
      `INSERT INTO findings (repository, source, id, pr, tool, kind, stops, answer, url, at)
       VALUES (?, 'ci', ?, ?, 'fallow', ?, 1, ?, ?, ?)`,
    ).bind(REPOSITORY, String(++seq), pr, kind, answer, `u${seq}`, now - days * DAY);
  await env.DB.batch([
    finding("often", 1, 1, "false-positive"),
    finding("often", 1, 2),
    finding("often", 2, 3),
    finding("often", 3, 4),
    finding("often", 4, 40),
    finding("often", 5, 70),
    // 同じ PR だけ・種類が無い・PR が分からない
    finding("same", 1, 1),
    finding("same", 1, 1),
    finding("same", 1, 1),
    ...[1, 2, 3].map((pr) => finding(null, pr, 1)),
    ...[1, 2, 3].map(() => finding("no-pr", null, 1)),
  ]);
  expect(await run(repeatedFindings)).toEqual([
    {
      repository: REPOSITORY,
      tool: "fallow",
      kind: "often",
      prs: 3,
      prs_before: 1,
      findings: 4,
      stops: 4,
      false_positives: 1,
      example: "u1",
    },
  ]);
});
