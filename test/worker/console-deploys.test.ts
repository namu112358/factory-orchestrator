/**
 * 管理画面の「配布の前後」（src/console/deploys-api.ts）。比べ方は test/core/deploys.test.ts が確かめる
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";

import { call, cleanConsole, NOW, prepareConsole, seed, signIn } from "./support/console.ts";

const TABLES = ["deploys", "worker_status", "runs", "sessions", "otel_events", "pr_revisions"];
beforeAll(prepareConsole);
beforeEach(seed);
afterEach(async () => {
  vi.restoreAllMocks();
  await cleanConsole();
  await env.DB.batch(TABLES.map((table) => env.DB.prepare(`DELETE FROM ${table}`)));
});

const DEPLOYS = "/api/accounts/acme/deploys";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const add = (sql: string, ...values: (string | number | null)[]) =>
  env.DB.prepare(sql).bind(...values);

type Ran = {
  repository?: string;
  job?: string;
  fired?: number | null;
  claimed?: number | null;
  ended?: number;
  end?: string | null;
};
const ran = (issue: number, over: Ran = {}) => {
  const claimed = over.claimed === undefined ? NOW - DAY : over.claimed;
  return add(
    `INSERT INTO runs (repository, issue, run, job, requested_at, fired_at, claimed_at, ended_at, end_kind)
     VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?)`,
    over.repository ?? "acme/APP",
    issue,
    over.job ?? "implement",
    NOW - DAY,
    over.fired === undefined ? claimed : over.fired,
    claimed,
    over.ended ?? NOW - DAY + HOUR,
    over.end === undefined ? "done" : over.end,
  );
};
const deployed = (worker: string, at: number, version: string) =>
  add(
    "INSERT INTO deploys (worker, deployed_at, version, sha, guides) VALUES (?, ?, ?, 'abc', 'g')",
    worker,
    at,
    version,
  );

const read = async () => {
  const response = await call(DEPLOYS, await signIn("code-external"));
  expect(response.status).toBe(200);
  return (await response.json()) as Record<string, unknown>;
};

it("そのアカウントの Worker の配布だけを出す", async () => {
  await env.DB.batch([
    add(
      "INSERT INTO worker_status (account, facts, checked_at) VALUES ('acme', ?, ?)",
      JSON.stringify({ url: "https://mine.example" }),
      NOW,
    ),
    deployed("https://mine.example", NOW - 2 * DAY, "v1"),
    deployed("https://other.example", NOW - DAY, "v2"),
    deployed("https://mine.example", NOW - 60 * DAY, "v0"),
  ]);
  expect((await read())["days"]).toMatchObject([
    { from: NOW - 2 * DAY, deploys: [{ sha: "abc" }], before_sha: "abc", others: 0 },
  ]);
});

it("終わった回を、見てよいリポジトリの分だけ、受け取った時刻に出す", async () => {
  await env.DB.batch([
    ran(1),
    ran(2, { job: "refine", claimed: NOW - DAY + 1 }),
    ran(3, { end: "expired", claimed: NOW - DAY + 2 }),
    // 起動を試していない・替わった・まだ終わっていない・見てはいけない・古い
    ran(4, { claimed: null, end: "expired" }),
    ran(5, { end: "superseded" }),
    ran(6, { end: null }),
    ran(7, { repository: "Acme/secret" }),
    ran(8, { claimed: NOW - 50 * DAY }),
    add("INSERT INTO sessions (repository, session_id, issue, run) VALUES ('acme/APP', 's', 1, 1)"),
    add(
      `INSERT INTO otel_events (repository, id, name, at, session_id, cost_usd, attributes,
         attribute_keys, resource, resource_keys, received_at)
       VALUES ('acme/APP', 'e', 'claude_code.api_request', 1, 's', 2.5, '{}', '[]', '{}', '[]', 1)`,
    ),
  ]);
  expect((await read())["runs"]).toEqual([
    { at: NOW - DAY, stopped: false, minutes: 60, cost: 2.5 },
    { at: NOW - DAY + 1, stopped: false, minutes: null, cost: null },
    { at: NOW - DAY + 2, stopped: true, minutes: null, cost: null },
  ]);
});

it("まだ終わっていない回より後に受け取った回は、比べに入れない", async () => {
  await env.DB.batch([
    add(
      "INSERT INTO worker_status (account, facts, checked_at) VALUES ('acme', ?, ?)",
      JSON.stringify({ url: "https://mine.example" }),
      NOW,
    ),
    deployed("https://mine.example", NOW - 10 * HOUR, "v1"),
    ran(1, { claimed: NOW - 5 * HOUR }),
    ran(2, { claimed: NOW - 4 * HOUR, end: null }),
    ran(3, { claimed: NOW - 3 * HOUR }),
    // 終わりの記録が抜けた古い行は待たない
    ran(4, { claimed: NOW - 2 * DAY, end: null }),
  ]);
  const body = await read();
  expect(body["days"]).toMatchObject([
    { comparisons: [{ measure: "stopped", after: { hit: 0, total: 1 } }, {}, {}, {}] },
  ]);
  expect(body["runs"]).toHaveLength(2);
});

it("自動の PR だけを出す", async () => {
  await env.DB.batch([
    ...[31, 32].map((pr) =>
      add(
        "INSERT INTO pull_requests (repository, pr, issue, merged_at) VALUES ('Acme/app', ?, 9, ?)",
        pr,
        NOW - DAY,
      ),
    ),
    ran(9, { repository: "Acme/app" }),
    add(
      `INSERT INTO pr_revisions (repository, pr, sha, seq, issue, run, first_seen_at)
       VALUES ('Acme/app', 31, 's', 1, 9, 1, 1)`,
    ),
  ]);
  expect((await read())["pulls"]).toMatchObject([{ at: NOW - DAY, troubled: false }]);
});

it("表がまだ無くても、記録が無いものとして返し、書き込みは受けない", async () => {
  await env.DB.prepare("ALTER TABLE deploys RENAME TO deploys_hidden").run();
  try {
    expect(await read()).toMatchObject({ days: [], runs: [], pulls: [], window_days: 7 });
  } finally {
    await env.DB.prepare("ALTER TABLE deploys_hidden RENAME TO deploys").run();
  }
  const who = await signIn("code-a");
  expect((await call(DEPLOYS, { ...who, method: "PUT", body: {} })).status).toBe(405);
});
