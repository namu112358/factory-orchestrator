/**
 * 管理画面の「PR の結果」（src/console/results-api.ts）。数え方そのものは pull-outcomes.test.ts が確かめる
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, expect, it } from "vitest";

import { call, cleanConsole, NOW, prepareConsole, seed, signIn } from "./support/console.ts";

beforeAll(prepareConsole);
beforeEach(seed);
afterEach(cleanConsole);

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
        mode: "shadow",
        summary: { auto: { merged: 0 }, other: { merged: 2, costed: 0, average_usd: null } },
        pulls: [
          { pr: 12, merged_at: NOW - DAY, driver: "other", cost_usd: null, reverted: false },
          { pr: 11 },
        ],
      },
    ],
  });
});

it("書き込みは受けない", async () => {
  const who = await signIn("code-a");
  expect((await call(RESULTS, { ...who, method: "PUT", body: {} })).status).toBe(405);
});
