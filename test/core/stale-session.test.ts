import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  hasLivePull,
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
});

describe("hasLivePull", () => {
  const from = (extra: Record<string, unknown>) => ({
    event: "cross-referenced",
    source: { issue: { pull_request: {}, ...extra } },
  });

  it("開いた PR か、閉じてから 3 日たっていない PR の参照があれば、続いていると読む", () => {
    assert.equal(hasLivePull([from({ state: "open", closed_at: null })], NOW), true);
    const closed = (ms: number) => [from({ state: "closed", closed_at: at(NOW - ms) })];
    assert.equal(hasLivePull(closed(STALE_SESSION_MS - 1), NOW), true);
    assert.equal(hasLivePull(closed(STALE_SESSION_MS), NOW), false);
  });

  it("Issue からの参照と、ほかの出来事は数えない", () => {
    const rows = [
      from({ state: "open", pull_request: undefined }),
      { event: "labeled" },
      "壊れた行",
    ];
    assert.equal(hasLivePull(rows, NOW), false);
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
