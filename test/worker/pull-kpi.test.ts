/**
 * マージした PR の KPI の問い合わせ（queries/pull-kpi.sql）
 */
import { env } from "cloudflare:workers";
import { afterEach, expect, it } from "vitest";

import pullKpi from "../../queries/pull-kpi.sql?raw";

const TABLES = ["pull_facts", "runs", "pr_revisions", "pull_outcomes"];
afterEach(() => env.DB.batch(TABLES.map((table) => env.DB.prepare(`DELETE FROM ${table}`))));

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const MERGED = Date.UTC(2026, 11, 1, 16);
const add = (sql: string, ...values: (string | number | null)[]) =>
  env.DB.prepare(sql).bind(...values);

const fact = (pr: number, byPerson = 0, first: number | null = MERGED - HOUR) =>
  add(
    `INSERT INTO pull_facts (repository, pr, merged_at, by_person, first_commit_at, review_failed,
       sonar_failed, returned) VALUES ('acme/APP', ?, ?, ?, ?, 2, 1, 2)`,
    pr,
    MERGED - pr,
    byPerson,
    first,
  );

/** PR に seq 番目の commit を積んだ、仕事 job の回 */
const pushed = (pr: number, seq: number, job: string, claimed: number) => [
  add(
    "INSERT INTO runs (repository, issue, run, job, claimed_at) VALUES ('Acme/app', ?, ?, ?, ?)",
    pr,
    seq,
    job,
    claimed,
  ),
  add(
    `INSERT INTO pr_revisions (repository, pr, sha, seq, issue, run, first_seen_at)
     VALUES ('Acme/app', ?1, ?2, ?2, ?1, ?2, 1)`,
    pr,
    seq,
  ),
];

const outcome = (pr: number, at: number) =>
  add(
    `INSERT INTO pull_outcomes (repository, pr, kind, source_kind, source, at, received_at)
     VALUES ('Acme/app', ?1, 'caused-fix', 'pull', 9, ?2, ?2)`,
    pr,
    at,
  );

const read = async () => (await env.DB.prepare(pullKpi).all()).results;

it("人が通した PR・AI の回が作った PR・着手の分からない PR を分ける", async () => {
  await env.DB.batch([
    fact(1),
    ...pushed(1, 1, "implement", MERGED - 3 * HOUR),
    ...pushed(1, 2, "fix", MERGED - 2 * HOUR),
    fact(2), // 人が作り、回が直しただけ
    ...pushed(2, 1, "fix", MERGED - 3 * HOUR),
    fact(3, 1),
    fact(4, 0, null),
  ]);
  const counts = { review_failed: 2, sonar_failed: 1, returned: 2, troubled: 0 };
  expect(await read()).toMatchObject([
    { pr: 1, auto: 1, unattended: 1, lead_minutes: 180, ...counts },
    { pr: 2, auto: 1, unattended: 0, lead_minutes: 60, ...counts },
    { pr: 3, auto: 0, unattended: 0, lead_minutes: 60, ...counts },
    { pr: 4, auto: 1, unattended: 0, lead_minutes: null, ...counts },
  ]);
  expect((await read())[0]?.["merged_at_jst"]).toBe("2026-12-02 00:59:59");
});

it("マージから 14 日の内に直しの原因とされた PR だけに印を付ける", async () => {
  await env.DB.batch([
    fact(1),
    outcome(1, MERGED + 13 * DAY),
    fact(2),
    outcome(2, MERGED + 15 * DAY),
  ]);
  expect(await read()).toMatchObject([
    { pr: 1, troubled: 1 },
    { pr: 2, troubled: 0 },
  ]);
});
