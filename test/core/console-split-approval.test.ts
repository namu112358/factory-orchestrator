import assert from "node:assert/strict";
import { it } from "node:test";

import { answerOf, parseSplitAsk } from "../../src/console/core/split-approval.ts";

it("断る理由ごとに、次にすることの違う答えを返す", () => {
  const cases = [
    ["stale", 409, /案が変わりました/u],
    ["no-permission", 403, /権限が GitHub に無い/u],
    ["permission-unknown", 502, /確かめられませんでした/u],
    ["not-live", 409, /「running」でない/u],
  ] as const;
  for (const [result, status, text] of cases) {
    const answer = answerOf(result);
    assert.ok("error" in answer, result);
    assert.equal(answer.status, status);
    assert.match(answer.error, text);
  }
});

it("積んだ案と分け終えた案は、誤りにせず段階を返す", () => {
  assert.deepEqual(answerOf("requested"), { stage: "building" });
  assert.deepEqual(answerOf("finished"), { stage: "finished" });
});

it("進まなかった頼みと、知らない結果は、認められなかったと答える", () => {
  for (const result of ["queued", "running", "failed", "", "new-word"]) {
    const answer = answerOf(result);
    assert.ok("error" in answer && answer.status === 502, result);
    assert.match(answer.error, /認められませんでした/u);
  }
});

it("画面に出していた案の番号の無い頼みは読まない", () => {
  const ask = { repository: "acme/app", issue: 7, plan: "0123456789ab" };
  assert.deepEqual(parseSplitAsk(ask), ask);
  const { plan: _plan, ...without } = ask;
  assert.equal(parseSplitAsk(without), null);
  assert.equal(parseSplitAsk({ ...ask, plan: "main" }), null);
});
