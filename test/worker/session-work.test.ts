/** 人と進めるセッションの作業を受ける口（POST /work） */
import { env } from "cloudflare:workers";
import { beforeEach, expect, it, vi } from "vitest";

import { handleSessionWork } from "../../src/dispatch/session-work.ts";
import { clearRecords, rows } from "./support/records.ts";

const KEY = "test-session-pull-key";
const work = { session_id: "s-1", kind: "survey", title: "調べる" };
let at = 0;

beforeEach(async () => {
  at = 0;
  await clearRecords();
});

const tell = (body: unknown, over: object = {}, key = KEY) =>
  handleSessionWork(
    new Request("https://worker.example/work", {
      method: "POST",
      headers: { "x-factory-pull-key": key },
      body: JSON.stringify(body),
    }),
    { ...env, SESSION_PULL_KEY: KEY, GITHUB_REPOSITORY: "o/r", ...over } as unknown as Env,
    () => (at += 1),
  );
const kept = () =>
  rows<{ at: number; kind: string }>("SELECT at, kind FROM session_works ORDER BY at");

it("作業を替えるたびに 1 行足し、同じ作業を続けて伝えても増やさない", async () => {
  for (const kind of ["survey", "survey", "fix", "survey"]) {
    expect((await tell({ ...work, kind })).status).toBe(200);
  }
  expect(await kept()).toEqual([
    { at: 1, kind: "survey" },
    { at: 3, kind: "fix" },
    { at: 4, kind: "survey" },
  ]);
});

it("前に作った PR を名指しすると、同じ題でも別の作業として残す", async () => {
  await tell(work);
  await tell({ ...work, pr: 7 });
  expect(await rows("SELECT at, pr FROM session_works ORDER BY at")).toEqual([
    { at: 1, pr: null },
    { at: 2, pr: 7 },
  ]);
});

it("鍵が違う・置いていない・形が合わないときは断り、残さない", async () => {
  expect((await tell(work, {}, "bad")).status).toBe(401);
  expect((await tell(work, { SESSION_PULL_KEY: "" })).status).toBe(401);
  expect((await tell({ ...work, kind: "other" })).status).toBe(400);
  expect(await kept()).toEqual([]);
});

it("書けなければ 503 で返す", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const DB = {
    prepare: () => {
      throw new Error("no such table");
    },
  };
  expect((await tell(work, { DB })).status).toBe(503);
});
