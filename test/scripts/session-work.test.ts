import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { tellWork } from "../../scripts/session-work.ts";

const env = { FACTORY_WORKER_URL: "https://worker.example", CLAUDE_CODE_SESSION_ID: "s-1" };
const ports = (status = 200) => {
  const asked: { url: string; body: unknown }[] = [];
  return {
    asked,
    git: () => "https://github.com/o/r.git",
    fetch: ((url: string, init: RequestInit) => {
      asked.push({ url, body: JSON.parse(String(init.body)) });
      return Promise.resolve(new Response("answer", { status }));
    }) as typeof fetch,
  };
};

describe("今の作業を伝える（scripts/session-work.ts）", () => {
  it("種類・題・セッションを、origin のリポジトリの口に送る", async () => {
    const p = ports();
    const sent = await tellWork(["--kind", "survey", "--title", "調べる"], env, p);
    assert.deepEqual(sent, { ok: true, answer: "answer" });
    assert.deepEqual(p.asked, [
      {
        url: "https://worker.example/r/o/r/work",
        body: { kind: "survey", title: "調べる", session_id: "s-1" },
      },
    ]);
  });

  it("断られた答えを返す", async () => {
    const sent = await tellWork(["--kind", "fix", "--title", "直す"], env, ports(401));
    assert.deepEqual(sent, { ok: false, answer: "HTTP 401: answer" });
  });

  it("種類が無い・違うときは一覧を、送り先が無いときは理由を出し、送らない", async () => {
    const p = ports();
    for (const args of [[], ["--kind", "other", "--title", "題"], ["--kind", "fix"]]) {
      await assert.rejects(tellWork(args, env, p), /survey（調査/u);
    }
    await assert.rejects(tellWork(["--kind", "fix", "--title", "題"], {}, p), /作業を伝えません/u);
    assert.deepEqual(p.asked, []);
  });
});
