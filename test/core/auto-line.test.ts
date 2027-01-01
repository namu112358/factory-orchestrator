import assert from "node:assert/strict";
import { it } from "node:test";

import { refinedIn } from "../../src/director/core/next-work.ts";
import { MAX_NOTE_LENGTH } from "../../src/flow/core/interactive-note.ts";
import { wideNote } from "../../src/flow/core/wide-note.ts";
import { HOUR, ledger, run, T0 } from "./support/plan-fixtures.ts";

it("実装に回して終わったと読むのは、今のまとまりの、いちばん新しい整えの回だけ", () => {
  const refine = (n: number, end: "refined" | "blocked") =>
    run({ run: n, job: "refine", end, requestedAt: T0 + n * HOUR });
  const implement = run({ run: 3, job: "implement", requestedAt: T0 + 3 * HOUR });
  assert.equal(refinedIn(ledger()), false);
  assert.equal(refinedIn(ledger([refine(1, "blocked"), refine(2, "refined"), implement])), true);
  assert.equal(refinedIn(ledger([refine(1, "refined"), refine(2, "blocked")])), false);
  const closed = { closedAt: T0 + 2 * HOUR };
  assert.equal(refinedIn(ledger([refine(1, "refined"), implement], [], closed)), false);
});

it("進めた段階のコメントは、印で始まり、理由と止め方を書く", () => {
  const text = wideNote(3);
  assert.ok(text.startsWith("<!-- routines-metrics:wide-note run=3 -->\n"));
  assert.match(text, /段階は「広い」/u);
  assert.match(text, /`next:human` を付けて/u);
  assert.ok(text.length <= MAX_NOTE_LENGTH);
});
