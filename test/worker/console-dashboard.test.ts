/**
 * 管理画面のダッシュボード（src/console/dashboard-api.ts）。数え方は test/core/kpi.test.ts が確かめる
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";

import { call, cleanConsole, NOW, prepareConsole, seed, signIn } from "./support/console.ts";

const TABLES = [
  "deploys",
  "pull_facts",
  "runs",
  "pr_revisions",
  "pull_outcomes",
  "session_works",
  "session_pulls",
  "otel_events",
  "routine_claims",
];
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
  return (await response.json()) as {
    pulls: Record<string, unknown>[];
    days: unknown[];
    works: Record<string, unknown>[];
  };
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

const spent = (session: string, at: number, cost: number | null) =>
  add(
    `INSERT INTO otel_events (repository, id, name, at, session_id, cost_usd, attributes, attribute_keys,
       resource, resource_keys, received_at)
     VALUES ('', ?, 'claude_code.api_request', ?, ?, ?, '{}', '[]', '{}', '[]', 1)`,
    `${session}-${at}`,
    at,
    session,
    cost,
  );
const told = (session: string, at: number, kind: string, title: string) =>
  add(
    `INSERT INTO session_works (repository, session_id, at, kind, title)
     VALUES ('acme/APP', ?, ?, ?, ?)`,
    session,
    at,
    kind,
    title,
  );
const linked = (session: string, pr: number, title: string, at = NOW) =>
  add(
    `INSERT INTO session_pulls (repository, session_id, pr, title, at)
     VALUES ('acme/APP', ?, ?, ?, ?)`,
    session,
    pr,
    title,
    at,
  );
const costs = async () =>
  (await read()).works.map(({ kind, title, pr, cost }) => [kind, title, pr, cost]);

it("作業を替えた時刻で費用を分け、はじめに伝える前の分は、はじめの作業に入れる", async () => {
  await env.DB.batch([
    spent("a", NOW - 5, 1),
    told("a", NOW - 4, "survey", "調べる"),
    spent("a", NOW - 3, 2),
    told("a", NOW - 2, "fix", "直す"),
    spent("a", NOW - 2, 4),
    spent("a", NOW - 1, 8),
    // 作業を伝えたセッションの PR は、作業のほうで数える
    linked("a", 1, "fix(console): 直す"),
  ]);
  expect(await costs()).toEqual([
    ["fix", "直す", null, 12],
    ["survey", "調べる", null, 3],
  ]);
});

it("作業を伝えずに PR を作ったセッションは、PR を作った時刻で分け、種類を題から読む", async () => {
  await env.DB.batch([
    spent("b", NOW - 3, 1),
    linked("b", 1, "feat(console): 足す", NOW - 2),
    spent("b", NOW - 1, 2),
    linked("b", 2, "題だけ"),
  ]);
  expect(await costs()).toEqual([
    ["build", "足す", 1, 1],
    [null, "題だけ", 2, 2],
  ]);
});

it("費用の記録が無い作業は、0 でなく null で返す", async () => {
  await env.DB.batch([told("a", NOW, "talk", "話す")]);
  expect(await costs()).toEqual([["talk", "話す", null, null]]);
});

it("自動の回・見てはいけないリポジトリ・30 日より前・どちらも無いセッションの費用は出さない", async () => {
  await env.DB.batch([
    told("run", NOW, "fix", "回"),
    spent("run", NOW, 1),
    add(
      `INSERT INTO routine_claims (id, issue, run, job, claimed, session_id, received_at)
       VALUES ('c', 1, 1, 'fix', 1, 'run', 0)`,
    ),
    told("secret", NOW, "fix", "秘密"),
    add("UPDATE session_works SET repository = 'Acme/secret' WHERE session_id = 'secret'"),
    spent("secret", NOW, 1),
    told("old", NOW - 40 * DAY, "fix", "前"),
    spent("old", NOW - 40 * DAY, 1),
    spent("nobody", NOW, 1),
  ]);
  expect(await costs()).toEqual([]);
});

it("日をまたいだ作業は、期間に入る日の分だけを、日ごとに出す", async () => {
  await env.DB.batch([
    told("long", NOW - 40 * DAY, "build", "長い"),
    ...[40, 3, 2].map((days) => spent("long", NOW - days * DAY, days)),
  ]);
  expect((await costs()).map(([, , , cost]) => cost)).toEqual([3, 2]);
});

it("表がまだ無くても、空で返す", async () => {
  const names = ["deploys", "pull_facts", "session_works"];
  await env.DB.batch(names.map((n) => env.DB.prepare(`ALTER TABLE ${n} RENAME TO ${n}_away`)));
  try {
    expect(await read()).toMatchObject({ days: [], pulls: [], works: [] });
  } finally {
    await env.DB.batch(names.map((n) => env.DB.prepare(`ALTER TABLE ${n}_away RENAME TO ${n}`)));
  }
});
