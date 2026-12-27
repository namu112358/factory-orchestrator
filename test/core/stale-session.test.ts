import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  isStaleSession,
  isStaleSessionRequest,
  STALE_SESSION_MS,
  staleSessionRequests,
} from "../../src/github/core/stale-session.ts";

const NOW = Date.UTC(2031, 0, 10);
const at = (ms: number) => new Date(ms).toISOString();
const OLD = at(NOW - STALE_SESSION_MS);

const issue = (number: number, extra: Record<string, unknown> = {}) => ({
  number,
  state: "open",
  labels: [{ name: "state:working" }],
  updated_at: OLD,
  ...extra,
});
const pull = (number: number, body: string | null) =>
  issue(number, { pull_request: {}, labels: [], body });
const found = (rows: unknown[]) => staleSessionRequests(rows, NOW).map((r) => r.issue);

describe("staleSessionRequests", () => {
  it("ちょうど 3 日動きの無い、印の付いた Issue だけを選ぶ", () => {
    const rows = [
      issue(1),
      issue(2, { updated_at: at(NOW - STALE_SESSION_MS + 1) }),
      issue(3, { labels: [{ name: "next:human" }] }),
      issue(4, { updated_at: null }),
      issue(5, { pull_request: {} }),
      "壊れた行",
    ];
    assert.deepEqual(staleSessionRequests(rows, NOW), [{ kind: "stale-session", issue: 1 }]);
  });

  it("開いた PR の本文に番号があれば、結び方を問わず選ばない", () => {
    const rows = [1, 2, 3, 12].map((n) => issue(n));
    const bodies = ["Closes #1", "Refs https://github.com/o/r/issues/2", "ref: #123", null];
    assert.deepEqual(found([...rows, ...bodies.map((b, i) => pull(50 + i, b))]), [3, 12]);
  });

  it("Issue の本文に出てくる番号は数えない", () => {
    assert.deepEqual(found([issue(1), issue(2, { labels: [], body: "#1 の続き" })]), [1]);
  });
});

describe("isStaleSession", () => {
  it("引き直した Issue が閉じている・印が無い・動いた・PR なら外さない", () => {
    assert.equal(isStaleSession(issue(1), NOW), true);
    for (const extra of [
      { state: "closed" },
      { labels: [] },
      { updated_at: at(NOW) },
      { pull_request: {} },
    ])
      assert.equal(isStaleSession(issue(1, extra), NOW), false, JSON.stringify(extra));
    assert.equal(isStaleSession(null, NOW), false);
  });
});

it("頼みの形を見分ける", () => {
  assert.equal(isStaleSessionRequest({ kind: "stale-session", issue: 1 }), true);
  assert.equal(isStaleSessionRequest({ kind: "stale-session", issue: 0 }), false);
  assert.equal(isStaleSessionRequest({ kind: "parent-issue", child: 1 }), false);
});
