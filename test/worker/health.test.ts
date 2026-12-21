import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { handleHealth } from "../../src/telemetry/health.ts";

function healthWith(vars: Record<string, string>): Promise<unknown> {
  const response = handleHealth(new Request("https://worker.example/health"), {
    ...env,
    ...vars,
  } as unknown as Env);
  expect(response.status, "状態が 200 である").toBe(200);
  return response.json();
}

describe("GET /health", () => {
  it("GIT_SHA が無いとき、200 と unknown・shadow・plan を返す", async () => {
    const response = await exports.default.fetch("https://worker.example/health");

    expect(response.status, "状態が 200 である").toBe(200);
    expect(await response.json(), "本文の鍵が 4 つだけで、今の設定の値を表す").toEqual({
      status: "ok",
      version: "unknown",
      mode: "shadow",
      engine: "plan",
    });
  });

  it("GIT_SHA に短い SHA を渡すと、version がその値になる", async () => {
    expect(await healthWith({ GIT_SHA: "abc1234" }), "version が渡した SHA である").toEqual({
      status: "ok",
      version: "abc1234",
      mode: "shadow",
      engine: "plan",
    });
  });

  it("40 文字の SHA も、そのまま返す", async () => {
    const sha = "0123456789abcdef0123456789abcdef01234567";
    expect(await healthWith({ GIT_SHA: sha }), "version が渡した SHA である").toMatchObject({
      version: sha,
    });
  });

  it.each([
    ["大文字", "ABC1234"],
    ["記号", "abc-123"],
    ["長すぎる", "0".repeat(41)],
    ["短すぎる", "abc"],
    ["空", ""],
    ["前後の空白", " abc1234 "],
  ])("形に合わない GIT_SHA（%s）は unknown になる", async (_label, sha) => {
    expect(await healthWith({ GIT_SHA: sha }), "version が unknown である").toMatchObject({
      version: "unknown",
    });
  });

  it("DIRECTOR_MODE が live のとき mode が live になる", async () => {
    expect(
      await healthWith({ DIRECTOR_MODE: "live", GIT_SHA: "abc1234" }),
      "正規化した値だけを返す",
    ).toEqual({ status: "ok", version: "abc1234", mode: "live", engine: "plan" });
  });

  it("DIRECTOR_MODE が paused のとき mode が paused になる", async () => {
    expect(await healthWith({ DIRECTOR_MODE: "paused" })).toMatchObject({ mode: "paused" });
  });

  it("知らない DIRECTOR_MODE は生の値を返さず shadow になり、DIRECTOR_ENGINE は読まない", async () => {
    expect(
      await healthWith({ DIRECTOR_MODE: "LIVE", DIRECTOR_ENGINE: "other" }),
      "生の値を返さない",
    ).toEqual({ status: "ok", version: "unknown", mode: "shadow", engine: "plan" });
  });

  it("ほかの道は 404 を返す", async () => {
    const response = await exports.default.fetch("https://worker.example/unknown");

    expect(response.status, "状態が 404 である").toBe(404);
  });
});
