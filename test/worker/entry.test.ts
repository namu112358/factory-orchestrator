/**
 * 起動した Routine が、`/claim` の前に取る手順（GET /entry/1）
 */
import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";

import entry from "../../docs/routine/entry.md";

const get = (path: string) => exports.default.fetch(`https://worker.example${path}`);

afterEach(async () => {
  await env.DB.exec("DELETE FROM repositories WHERE repository = 'owner/entry'");
});

describe("GET /entry/1", () => {
  it("鍵なしで、docs/routine/entry.md と同じ文を返す。1 行めは、貼った指示文が見る印", async () => {
    const response = await get("/entry/1");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("no-store");
    const text = await response.text();
    expect(text).toBe(entry);
    expect(text.split("\n")[0]).toBe("<!-- factory-entry:1 -->");
  });

  it("知らない版と、リポジトリの頭の付いた呼び出しは 404（台帳にあるリポジトリでも）", async () => {
    await env.DB.prepare(
      "INSERT INTO repositories (repository, mode, settings, updated_at) VALUES ('owner/entry', 'live', '{}', 0)",
    ).run();
    for (const path of ["/entry", "/entry/", "/entry/2", "/r/owner/entry/entry/1"]) {
      expect((await get(path)).status, path).toBe(404);
    }
  });
});
