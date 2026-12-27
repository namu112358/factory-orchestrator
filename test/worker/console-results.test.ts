/**
 * ダッシュボードの「PR ごとの費用と結果」（src/console/results-api.ts）。数え方そのものは pull-outcomes.test.ts が確かめる
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, expect, it } from "vitest";

import { call, cleanConsole, NOW, prepareConsole, seed, signIn } from "./support/console.ts";

beforeAll(prepareConsole);
beforeEach(seed);
afterEach(async () => {
  await cleanConsole();
  const tables = ["runs", "pr_revisions", "sessions", "otel_events", "pull_outcomes"];
  await env.DB.batch(tables.map((table) => env.DB.prepare(`DELETE FROM ${table}`)));
});

const RESULTS = "/api/accounts/acme/results";
const DAY = 24 * 60 * 60 * 1000;

const merged = (repository: string, pr: number, at: number) =>
  env.DB.prepare("INSERT INTO pull_requests (repository, pr, merged_at) VALUES (?, ?, ?)").bind(
    repository,
    pr,
    at,
  );

it("この 30 日にマージした PR だけを、台帳と大文字小文字が違っても、新しい順に出す", async () => {
  await env.DB.batch([
    merged("acme/APP", 11, NOW - 2 * DAY),
    merged("acme/APP", 12, NOW - DAY),
    merged("acme/APP", 13, NOW - 31 * DAY),
    merged("Acme/secret", 14, NOW - DAY),
    merged("other/tool", 15, NOW - DAY),
  ]);
  const response = await call(RESULTS, await signIn("code-external"));
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    days: 30,
    repositories: [
      {
        repository: "Acme/app",
        summary: { auto: { merged: 0 }, other: { merged: 2, costed: 0, average_usd: null } },
        pulls: [
          { pr: 12, merged_at: NOW - DAY, driver: "other", cost_usd: null, reverted: false },
          { pr: 11 },
        ],
      },
    ],
  });
});

it("自動の回の PR の、費用・直しの回・その後を渡す", async () => {
  const at = NOW - 20 * DAY;
  const add = (sql: string, ...values: (string | number)[]) => env.DB.prepare(sql).bind(...values);
  await env.DB.batch([
    add(
      "INSERT INTO pull_requests (repository, pr, issue, merged_at) VALUES ('Acme/app', 21, 5, ?)",
      at,
    ),
    ...["implement", "fix"].flatMap((job, i) => [
      add(
        "INSERT INTO runs (repository, issue, run, job, claimed_at) VALUES ('Acme/app', 5, ?, ?, 1)",
        i + 1,
        job,
      ),
      add(
        `INSERT INTO pr_revisions (repository, pr, sha, seq, issue, run, first_seen_at)
         VALUES ('Acme/app', 21, ?, ?, 5, ?, 1)`,
        `s${i}`,
        i + 1,
        i + 1,
      ),
    ]),
    add(
      "INSERT INTO sessions (repository, session_id, issue, run) VALUES ('Acme/app', 'results', 5, 1)",
    ),
    add(
      `INSERT INTO otel_events (repository, id, name, at, session_id, cost_usd, attributes,
         attribute_keys, resource, resource_keys, received_at)
       VALUES ('Acme/app', 'results', 'claude_code.api_request', 1, 'results', 2.5, '{}', '[]', '{}', '[]', 1)`,
    ),
    ...["reverted", "caused-fix"].map((kind) =>
      add(
        `INSERT INTO pull_outcomes (repository, pr, kind, source_kind, source, at, received_at)
         VALUES ('Acme/app', 21, ?, 'pull', 22, ?, ?)`,
        kind,
        at,
        at,
      ),
    ),
  ]);
  const { repositories } = (await (await call(RESULTS, await signIn("code-external"))).json()) as {
    repositories: unknown[];
  };
  expect(repositories).toMatchObject([
    {
      summary: { auto: { merged: 1, partial: 1, average_usd: 2.5, reverted: 1, caused_fix: 1 } },
      pulls: [
        {
          driver: "auto",
          job: "implement",
          cost_usd: 2.5,
          missing_runs: 1,
          fix_runs: 1,
          reverted: true,
          caused_fix: true,
        },
      ],
    },
  ]);
});

it("書き込みは受けない", async () => {
  const who = await signIn("code-a");
  expect((await call(RESULTS, { ...who, method: "PUT", body: {} })).status).toBe(405);
});
