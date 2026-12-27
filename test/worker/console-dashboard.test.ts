/**
 * 管理画面のダッシュボード（src/console/dashboard-api.ts）。数え方は test/core/kpi.test.ts が確かめる
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";

import { call, cleanConsole, NOW, prepareConsole, seed, signIn } from "./support/console.ts";

const TABLES = ["deploys", "pull_facts", "runs", "pr_revisions", "pull_outcomes"];
beforeAll(prepareConsole);
beforeEach(seed);
afterEach(async () => {
  vi.restoreAllMocks();
  await cleanConsole();
  await env.DB.batch(TABLES.map((table) => env.DB.prepare(`DELETE FROM ${table}`)));
});

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const add = (sql: string, ...values: (string | number | null)[]) =>
  env.DB.prepare(sql).bind(...values);

const fact = (pr: number, over: { repository?: string; at?: number; first?: number | null } = {}) =>
  add(
    `INSERT INTO pull_facts (repository, pr, merged_at, by_person, first_commit_at, review_failed,
       sonar_failed, returned) VALUES (?, ?, ?, 0, ?, 2, 1, 2)`,
    over.repository ?? "acme/APP",
    pr,
    over.at ?? NOW - DAY,
    over.first === undefined ? NOW - DAY - HOUR : over.first,
  );

/** 仕事 job の回が最初に積んだ PR。回は、マージの 3 時間前に受け取った */
const pushed = (pr: number, job: string) => [
  add(
    "INSERT INTO pull_requests (repository, pr, issue, merged_at) VALUES ('acme/APP', ?1, ?1, ?2)",
    pr,
    NOW - DAY,
  ),
  add(
    `INSERT INTO runs (repository, issue, run, job, claimed_at) VALUES ('acme/APP', ?, 1, ?, ?)`,
    pr,
    job,
    NOW - DAY - 3 * HOUR,
  ),
  add(
    `INSERT INTO pr_revisions (repository, pr, sha, seq, issue, run, first_seen_at)
     VALUES ('acme/APP', ?1, 's', 1, ?1, 1, 1)`,
    pr,
  ),
];

const read = async () => {
  const response = await call("/api/accounts/acme/dashboard", await signIn("code-external"));
  expect(response.status).toBe(200);
  return (await response.json()) as { pulls: Record<string, unknown>[]; days: unknown[] };
};

it("見てよいリポジトリの、期間の中の PR だけを出す", async () => {
  await env.DB.batch([
    fact(1),
    fact(2, { repository: "Acme/secret" }),
    fact(3, { at: NOW - 80 * DAY }),
    fact(4, { first: null }),
  ]);
  const same = { repository: "acme/APP", at: NOW - DAY, auto: true, unattended: false };
  const counts = { review_failed: 2, sonar_failed: 1, returned: 2, troubled: false };
  expect((await read()).pulls).toEqual([
    { ...same, ...counts, lead: 60 },
    { ...same, ...counts, lead: null },
  ]);
});

it("AI の回が作った PR は受け取った時刻から数え、人が作って回が直しただけの PR と分ける", async () => {
  await env.DB.batch([fact(1), ...pushed(1, "implement"), fact(2), ...pushed(2, "fix")]);
  expect((await read()).pulls).toMatchObject([
    { unattended: true, lead: 180 },
    { unattended: false, lead: 60 },
  ]);
});

it("後で直しを生んだ PR に印を付ける", async () => {
  await env.DB.batch([
    fact(1),
    ...pushed(1, "implement"),
    add(
      `INSERT INTO pull_outcomes (repository, pr, kind, source_kind, source, at, received_at)
       VALUES ('acme/APP', 1, 'caused-fix', 'pull', 9, ?1, ?1)`,
      NOW,
    ),
  ]);
  expect((await read()).pulls).toMatchObject([{ troubled: true }]);
});

it("そのアカウントの Worker の配布だけを出す", async () => {
  const deployed = (worker: string, at: number) =>
    add(
      "INSERT INTO deploys (worker, deployed_at, version, sha, guides) VALUES (?, ?, 'v', 'abc', 'g')",
      worker,
      at,
    );
  await env.DB.batch([
    add(
      "INSERT INTO worker_status (account, facts, checked_at) VALUES ('acme', ?, ?)",
      JSON.stringify({ url: "https://mine.example" }),
      NOW,
    ),
    deployed("https://mine.example", NOW - 2 * DAY),
    deployed("https://other.example", NOW - DAY),
    deployed("https://mine.example", NOW - 90 * DAY),
  ]);
  expect((await read()).days).toMatchObject([
    { from: NOW - 2 * DAY, deploys: [{ at: NOW - 2 * DAY, sha: "abc" }] },
  ]);
});

it("表がまだ無くても、空で返す", async () => {
  const names = ["deploys", "pull_facts"];
  await env.DB.batch(names.map((n) => env.DB.prepare(`ALTER TABLE ${n} RENAME TO ${n}_away`)));
  try {
    expect(await read()).toMatchObject({ days: [], pulls: [] });
  } finally {
    await env.DB.batch(names.map((n) => env.DB.prepare(`ALTER TABLE ${n}_away RENAME TO ${n}`)));
  }
});
