/**
 * マージした PR の記録（src/reconcile/pull-facts.ts）。読み分けは test/core/pull-facts.test.ts が確かめる
 */
import { env } from "cloudflare:workers";
import { afterEach, expect, it } from "vitest";

import { keepPullFacts } from "../../src/reconcile/pull-facts.ts";

const NOW = Date.parse("2026-12-20T00:00:00Z");
const REPOSITORY = "owner/repo";
const given = { ...env, GITHUB_READ_TOKEN: "test-token-not-real", GITHUB_REPOSITORY: REPOSITORY };

afterEach(async () => {
  await env.DB.exec("DELETE FROM pull_facts");
  await env.DB.exec("DELETE FROM check_results");
  await env.DB.exec("DELETE FROM pull_issues");
});

const merged = (number: number, body = "") => ({
  number,
  title: "feat: 題",
  body,
  merged_at: "2026-12-19T00:00:00Z",
  updated_at: "2026-12-19T00:00:00Z",
  head: { ref: "claude/x" },
  base: { ref: "main", repo: { full_name: REPOSITORY } },
});

/** 頭の commit c2 だけを Pullfrog と SonarQube Cloud が落とした PR。broken の PR は読めない */
function github(pulls: readonly number[], broken?: number, bodies: Record<number, string> = {}) {
  const asked: string[] = [];
  const fetcher = ((input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const path = url.pathname.replace(`/repos/${REPOSITORY}`, "");
    asked.push(path);
    const answer = (): unknown => {
      if (path === "/pulls") return pulls.map((number) => merged(number, bodies[number]));
      if (path.endsWith("/reviews")) return [];
      if (path.endsWith("/commits")) {
        return ["c1", "c2"].map((sha, i) => ({
          sha,
          commit: { author: { date: `2026-12-18T0${i}:00:00Z` } },
        }));
      }
      if (path.endsWith("/check-runs")) {
        const conclusion = path.includes("/c2/") ? "failure" : "success";
        return {
          check_runs: [
            { app: { slug: "pullfrog" }, name: "pullfrog-approval", conclusion },
            { app: { slug: "sonarqubecloud" }, name: "SonarCloud Code Analysis", conclusion },
          ],
        };
      }
      return { merged_by: { login: "mergify[bot]", type: "Bot" } };
    };
    return Promise.resolve(
      path === `/pulls/${broken}` ? Response.json({}, { status: 500 }) : Response.json(answer()),
    );
  }) as typeof fetch;
  return { asked, fetcher };
}

const saved = async () =>
  (await env.DB.prepare("SELECT * FROM pull_facts ORDER BY pr").all()).results;

it("だれが通したか・着手・突き返しを残し、2 度は読まない", async () => {
  const { asked, fetcher } = github([1]);
  await keepPullFacts(given, NOW, fetcher);
  expect(await saved()).toEqual([
    {
      repository: REPOSITORY,
      pr: 1,
      merged_at: Date.parse("2026-12-19T00:00:00Z"),
      by_person: 0,
      first_commit_at: Date.parse("2026-12-18T00:00:00Z"),
      review_failed: 1,
      sonar_failed: 1,
      // 同じ commit が両方で落ちた
      returned: 1,
      title: "feat: 題",
    },
  ]);
  asked.length = 0;
  await keepPullFacts(given, NOW, fetcher);
  expect(asked).toEqual(["/pulls"]);
});

it("題を残す前に記録した PR は、一覧から題だけを埋める", async () => {
  await keepPullFacts(given, NOW, github([1]).fetcher);
  await env.DB.exec("UPDATE pull_facts SET title = NULL, by_person = 1");
  const { asked, fetcher } = github([1]);
  await keepPullFacts(given, NOW, fetcher);
  expect(asked).toEqual(["/pulls"]);
  expect(await saved()).toMatchObject([{ title: "feat: 題", by_person: 1 }]);
});

it("本文が結ぶ Issue を残し、後で本文を直したら合わせ直す", async () => {
  const links = async () =>
    (await env.DB.prepare("SELECT pr, issue FROM pull_issues ORDER BY pr, issue").all()).results;
  await keepPullFacts(
    given,
    NOW,
    github([1, 2, 3], undefined, { 1: "Refs #7", 2: "Closes #8\nCloses #9" }).fetcher,
  );
  expect(await links()).toEqual([
    { pr: 1, issue: 7 },
    { pr: 2, issue: 8 },
    { pr: 2, issue: 9 },
  ]);
  // 事実はもう記録してある PR でも、結びは読み直す
  const { asked, fetcher } = github([1, 2, 3], undefined, { 1: "Closes #6", 3: "Refs #5" });
  await keepPullFacts(given, NOW, fetcher);
  expect(asked).toEqual(["/pulls"]);
  expect(await links()).toEqual([
    { pr: 1, issue: 6 },
    { pr: 3, issue: 5 },
  ]);
});

it("force push で消えた commit の不合格は、届いた記録から足す", async () => {
  await env.DB.batch(
    [
      ["gone", "pullfrog", "failure"],
      ["passed", "pullfrog", "success"],
      ["fake", "other-app", "failure"],
    ].map(([sha, app, conclusion]) =>
      env.DB.prepare(
        `INSERT INTO check_results (repository, pr, sha, name, app_slug, conclusion)
         VALUES (?, 1, ?, 'pullfrog-approval', ?, ?)`,
      ).bind(REPOSITORY, sha, app, conclusion),
    ),
  );
  await keepPullFacts(given, NOW, github([1]).fetcher);
  expect(await saved()).toMatchObject([{ review_failed: 2, sonar_failed: 1, returned: 2 }]);
});

it("読めない PR を飛ばして続け、次の回でもう一度読む", async () => {
  await expect(keepPullFacts(given, NOW, github([1, 2, 3], 2).fetcher)).rejects.toThrow("500");
  expect(await saved()).toMatchObject([{ pr: 1 }, { pr: 3 }]);
  await keepPullFacts(given, NOW, github([1, 2, 3]).fetcher);
  expect(await saved()).toHaveLength(3);
});

it("1 回に足す数を抑え、残りは次の回に足す", async () => {
  const { fetcher } = github(Array.from({ length: 70 }, (_, i) => i + 1));
  await keepPullFacts(given, NOW, fetcher);
  expect(await saved()).toHaveLength(60);
  await keepPullFacts(given, NOW, fetcher);
  expect(await saved()).toHaveLength(70);
});

/** Workers の無料の枠のように、limit 回を超えた呼び出しを断る */
const limited = (fetcher: typeof fetch, limit: number): typeof fetch => {
  let calls = 0;
  return (input, init) =>
    ++calls > limit
      ? Promise.reject(new Error("Too many subrequests by single Worker invocation."))
      : fetcher(input, init);
};

it("外への呼び出しを使い切ったら、誤りにせずに終え、残りは次の回に足す", async () => {
  const { asked, fetcher } = github([1, 2, 3, 4]);
  // 一覧に 1 回、1 件に 5 回（PR・レビュー・commit の一覧・commit 2 つ）
  await keepPullFacts(given, NOW, limited(fetcher, 13));
  expect(await saved()).toMatchObject([{ pr: 1 }, { pr: 2 }]);
  expect(asked).toHaveLength(13);
  // 同じ起動の、次のリポジトリは、一覧も読めない
  await keepPullFacts(given, NOW, limited(fetcher, 0));
  await keepPullFacts(given, NOW, limited(fetcher, 13));
  expect(await saved()).toHaveLength(4);
});
