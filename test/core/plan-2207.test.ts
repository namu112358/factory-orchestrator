/** Issue #2207: 期限切れの直しが残る PR が列に入ったときと、テストの台（step）が自動の解除と人の解除を分けること。値はすべて作り物。 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { countsAsTold } from "../../src/director/core/end-wait.ts";
import { plan } from "../../src/director/core/plan.ts";
import { LABELS } from "../../src/flow/core/labels.ts";
import {
  check,
  fires,
  HOUR,
  implemented,
  ledger,
  MIN,
  observed,
  pull,
  run,
  step,
  T0,
} from "./support/plan-fixtures.ts";

const NOW = T0 + 3 * HOUR;
const LABELED = [LABELS.implement, LABELS.working];
const GREEN = check("success", T0 + 2 * HOUR);
const expiredFix = () =>
  run({
    run: 2,
    job: "fix",
    sha: "a1",
    requestedAt: T0 + HOUR,
    end: "expired",
    endedAt: NOW - MIN,
  });

describe("期限切れの直しが残る PR が、マージの列に入っている", () => {
  const queued = pull({ draft: false, ci: { ...GREEN, unread: true }, review: GREEN });
  const seen = (ci = queued.ci) => observed({ labels: LABELED, pull: { ...queued, ci } });

  it("列に入っていて読まないチェックが残るだけなら、直しを出し直さず、列から外れて落ちたら頼む", () => {
    const first = step(ledger([implemented(), expiredFix()]), seen(), NOW);
    assert.deepEqual([first.p.phase, fires(first.p)], ["approve-wait", []]);
    const failed = plan(first.ledger, seen(check("failure", NOW)), NOW + MIN);
    assert.deepEqual(
      fires(failed).map((a) => a.job),
      ["fix"],
    );
  });
});

describe("step は、自動で解いた人待ちを、人が解いたものと分ける", () => {
  const seen = (ci = GREEN, labels: readonly string[] = LABELED) =>
    observed({ labels: [...labels], pull: pull({ ci, review: GREEN }) });
  const held = step(ledger([implemented()]), seen(check("cancelled", T0 + 2 * HOUR)), NOW);

  it("原因が消えて解けた行は、知らせたと数えない", () => {
    assert.equal(held.p.wait, "check-halted");
    const freed = step(held.ledger, seen(GREEN, held.observed.labels), NOW + MIN);
    assert.deepEqual(freed.ledger.waits.map(countsAsTold), [false]);
  });

  it("人がラベルを外して解いた行は、知らせたと数える", () => {
    const freed = step(held.ledger, seen(check("cancelled", T0 + 2 * HOUR)), NOW + MIN);
    assert.notEqual(freed.ledger.waits[0]?.releasedAt, null);
    assert.deepEqual(freed.ledger.waits.map(countsAsTold), [true]);
  });
});
