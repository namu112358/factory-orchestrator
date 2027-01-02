/**
 * 記録の置き場（D1）の大きさの API（src/console/storage-api.ts）
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

import { call, cleanConsole, NOW, prepareConsole, signIn } from "./support/console.ts";

const STORAGE = "/api/accounts/acme/storage";
const DAY = 24 * 60 * 60 * 1000;
const GB = 1_000_000_000;

const save = (daysAgo: number, size: number) => {
  const readAt = NOW - daysAgo * DAY;
  return env.DB.prepare("INSERT INTO d1_sizes (day, size, read_at) VALUES (?, ?, ?)")
    .bind(new Date(readAt).toISOString().slice(0, 10), size, readAt)
    .run();
};

beforeAll(prepareConsole);
afterEach(async () => {
  await cleanConsole();
  await env.DB.prepare("DELETE FROM d1_sizes").run();
});

describe("記録の置き場（D1）の大きさ", () => {
  it.each(["code-a", "code-external", "code-admin"])(
    "アカウントに入れる人なら、だれにでも同じ大きさと見込みの日を返す（%s）",
    async (code) => {
      for (const [daysAgo, size] of [
        [9, 5 * GB],
        [2, 7 * GB],
        [1, 7.1 * GB],
        [0, 7.2 * GB],
      ] as const) {
        await save(daysAgo, size);
      }
      const answer = await call(STORAGE, await signIn(code));
      expect(answer.status).toBe(200);
      expect(await answer.json()).toEqual({
        now: NOW,
        limit: 10 * GB,
        high: true,
        kind: "read",
        size: 7.2 * GB,
        ratio: 0.72,
        read_at: NOW,
        forecast: { kind: "growing", bytes_per_day: 0.1 * GB, full_at: NOW + 28 * DAY },
      });
    },
  );

  it("7 日より前に読めたきりでも、最後の値を、今の値と分けて返す", async () => {
    await save(30, 8 * GB);
    expect(await (await call(STORAGE, await signIn("code-a"))).json()).toEqual({
      now: NOW,
      limit: 10 * GB,
      high: true,
      kind: "unread",
      last: { size: 8 * GB, ratio: 0.8, read_at: NOW - 30 * DAY },
    });
  });

  it("入れないアカウントと、書き込みは断る", async () => {
    const who = await signIn("code-a");
    expect((await call("/api/accounts/elsewhere/storage", who)).status).toBe(403);
    expect((await call(STORAGE, { ...who, method: "PUT", body: {} })).status).toBe(405);
  });
});
