import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { localCiComment } from "../../src/ingest/core/local-ci.ts";

const MARKER = "<!-- local-ci-record clone=0b6f3c1e-8a55-4c8e-9d3a-2f1f6f0f7a11 -->";
const SHA = "15abe61776fb7651148cdd48a2d766b6a0902377";
const CHECK = { id: "lint", verdict: "pass", reasons: [], ms: 1, tools: [], jobs: [] };
const RUN = {
  head: SHA,
  base: null,
  at: "2026-12-31T04:00:00.000Z",
  complete: true,
  checks: [CHECK],
};

const read = (lines: string[], more: object = {}) =>
  localCiComment("issue_comment", {
    action: "created",
    issue: { number: 9201, pull_request: { url: "x" } },
    comment: { body: lines.join("\n"), author_association: "OWNER", user: { login: "someone" } },
    ...more,
  });

const runs = (...given: unknown[]) =>
  read([MARKER, ...given.map((run) => JSON.stringify(run))])?.runs.map(({ at }) => at);

describe("Local CI の記録のコメントを読む", () => {
  it("形の合わない回は丸ごと捨て、ほかの回は読む", () => {
    const bad = [
      { ...RUN, head: "15abe61" },
      { ...RUN, base: "main" },
      { ...RUN, at: "きのう" },
      { ...RUN, complete: "yes" },
      { ...RUN, checks: [] },
      { ...RUN, checks: [CHECK, { ...CHECK, id: "" }] },
      { ...RUN, checks: [CHECK, { ...CHECK, id: "a".repeat(201) }] },
      { ...RUN, checks: [CHECK, { ...CHECK, verdict: "maybe" }] },
      { ...RUN, checks: [CHECK, { ...CHECK, reasons: ["/home/me"] }] },
      { ...RUN, checks: [CHECK, { ...CHECK, ms: -1 }] },
      { ...RUN, checks: [CHECK, { ...CHECK, tools: [{ name: "node", version: "v26 x" }] }] },
      { ...RUN, checks: [CHECK, { ...CHECK, jobs: [1] }] },
    ];
    assert.deepEqual(runs(...bad), []);
    assert.deepEqual(runs(bad[0], RUN), [Date.parse(RUN.at)]);
    const mixed = read([MARKER, "{壊れた行", JSON.stringify(RUN)]);
    assert.deepEqual([mixed?.runs.length, mixed?.dropped], [1, 1]);
  });

  it("記録に無い項目（終了コードなど）は、読んでも渡さない", () => {
    const [run] =
      read([MARKER, JSON.stringify({ ...RUN, checks: [{ ...CHECK, exit: 1, output: "x" }] })])
        ?.runs ?? [];
    assert.deepEqual(run?.checks, [CHECK]);
  });

  it("印が 1 行めに無い・PR でない・消したコメントは読まない", () => {
    assert.equal(read(["こんにちは", MARKER, JSON.stringify(RUN)]), null);
    assert.equal(read([MARKER], { issue: { number: 1 } }), null);
    assert.equal(read([MARKER], { action: "deleted" }), null);
  });
});
