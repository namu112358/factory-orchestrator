import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

describe("GET /health", () => {
  it("200 と ok を返す", async () => {
    const response = await exports.default.fetch("https://worker.example/health");

    expect(response.status, "状態が 200 である").toBe(200);
    expect(await response.json(), "本文が ok を表す").toEqual({ status: "ok" });
  });

  it("ほかの道は 404 を返す", async () => {
    const response = await exports.default.fetch("https://worker.example/unknown");

    expect(response.status, "状態が 404 である").toBe(404);
  });
});
