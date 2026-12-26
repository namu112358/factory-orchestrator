import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { callOf } from "../../scripts/open-pull.ts";

const input = {
  title: "fix(hooks): 直す",
  body: "本文",
  head: "someone/feature",
  remote: "https://github.com/o/r.git",
};
const env = { FACTORY_WORKER_URL: "https://worker.example/", CLAUDE_CODE_SESSION_ID: "s-1" };

describe("人と進めるセッションの PR を頼む（scripts/open-pull.ts）", () => {
  it("origin のリポジトリの口に、題・本文・ブランチ・セッションを送る", () => {
    for (const remote of [input.remote, "git@github.com:o/r.git", "http://proxy/git/o/r"]) {
      const call = callOf({ ...input, remote }, env);
      assert.ok(typeof call !== "string");
      assert.equal(call.url, "https://worker.example/r/o/r/pull");
      assert.deepEqual(JSON.parse(call.body), {
        title: input.title,
        body: input.body,
        head: input.head,
        session_id: "s-1",
      });
      assert.equal("x-factory-pull-key" in call.headers, false);
    }
  });

  it("手元の鍵があれば、専用のヘッダで送る", () => {
    const call = callOf(input, { ...env, FACTORY_PULL_KEY: "k" });
    assert.ok(typeof call !== "string");
    assert.equal(call.headers["x-factory-pull-key"], "k");
  });

  it("送り先かセッションの ID が無ければ、理由を返す", () => {
    for (const name of Object.keys(env)) {
      assert.match(String(callOf(input, { ...env, [name]: "" })), /bot の名前で作れません/u);
    }
  });
});
