/** AI の回が作った PR（Issue のブランチの PR）に next:human が付いている間の決め方（src/director/core/held-pull.ts） */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { heldByAi } from "../../src/director/core/plan-ledger.ts";
import {
  gateState,
  plan,
  type Plan,
  type RunRow,
  type WaitRow,
} from "../../src/director/core/plan.ts";
import { readyCheck } from "../../src/dispatch/core/dispatch.ts";
import { occupiesSlot } from "../../src/dispatch/core/slot.ts";
import { updateBranchCheck } from "../../src/dispatch/core/update-branch.ts";
import { LABELS } from "../../src/flow/core/labels.ts";
import { GATE_MISSING_MS, MAX_FIXES, OUTSIDE_DEADLINE_MS } from "../../src/flow/core/rules.ts";
import { type ObservedPull, pickPull } from "../../src/github/core/observe.ts";
import {
  FAIL,
  firstOf,
  fires,
  HOUR,
  implemented,
  ISSUE,
  ledger,
  MIN,
  observed,
  PASS,
  pull,
  run,
  T0,
  types,
  waitRow,
  WORKING,
} from "./support/plan-fixtures.ts";

const NOW = T0 + HOUR;
const LATE = NOW + OUTSIDE_DEADLINE_MS;
const GREEN = { ci: PASS(NOW), review: PASS(NOW) };

type Case = {
  pull?: Partial<ObservedPull>;
  runs?: RunRow[];
  waits?: WaitRow[];
  labels?: string[];
  now?: number;
  slotless?: boolean;
};
const decide = (c: Case, held: boolean): Plan =>
  plan(
    ledger(c.runs ?? [implemented()], c.waits),
    observed({ labels: c.labels ?? WORKING, pull: pull({ ...c.pull, ...(held && { held }) }) }),
    c.now ?? NOW,
    { slotless: c.slotless ?? false },
  );
const occupies = (p: Plan, runs: RunRow[]) => occupiesSlot(gateState(p, ledger(runs)));

const fix = (n: number, o: Partial<RunRow> = {}) =>
  run({ run: n, job: "fix", pr: 20, sha: "a1", requestedAt: NOW, firedAt: NOW, ...o });
const spent = Array.from({ length: MAX_FIXES + 1 }, (_, i) =>
  fix(i + 2, { sha: `b${i}`, end: "fixed", endedAt: NOW }),
);
const rereview = run({ run: 2, job: "rereview", pr: 20, sha: "a1", requestedAt: NOW });
const expired = (n: number) => fix(n, { claimedAt: null, end: "expired", endedAt: NOW });
const READY = { ...GREEN, draft: false };

/** 印が無ければ、起動・頭の commit の替え・知らせのどれかになる姿 */
const MOVES: Record<string, Case & { does: string; parks?: string }> = {
  検査の失敗: { pull: { ci: FAIL(NOW) }, parks: "fix-wait", does: "fire" },
  変更の要求: { pull: { ...GREEN, changesRequestedAt: NOW }, parks: "fix-wait", does: "fire" },
  衝突: { pull: { ...GREEN, conflict: true }, parks: "fix-wait", does: "fire" },
  直しの上限の後の見直し: {
    pull: { ci: FAIL(NOW) },
    runs: [implemented(), ...spent],
    parks: "fix-wait",
    does: "fire",
  },
  期限切れの出し直し: { runs: [implemented(), expired(2)], does: "fire" },
  続けて期限切れ: { runs: [implemented(), expired(2), expired(3)], does: "wait" },
  この見直しで期限が切れた回: {
    runs: [implemented(), fix(2, { claimedAt: NOW })],
    now: LATE,
    does: "fire",
  },
  起動の失敗: {
    runs: [implemented(), fix(2, { claimedAt: null, end: "fire-failed", endedAt: NOW })],
    does: "wait",
  },
  レビューの起こし直し: { now: LATE, does: "fire" },
  起こし直した後の時間切れ: {
    runs: [implemented(), rereview],
    now: LATE + OUTSIDE_DEADLINE_MS,
    does: "wait",
  },
  止まったチェック: { pull: { ci: { state: "cancelled", completedAt: NOW } }, does: "wait" },
  列から外れた: {
    pull: { ...READY, queueLeft: true, behind: true },
    parks: "approve-wait",
    does: "update-branch",
  },
  列に戻す手が無い: { pull: { ...READY, queueLeft: true }, parks: "approve-wait", does: "wait" },
  門のチェックの欠け: {
    pull: { ...GREEN, gateMissing: ["gate"] },
    now: NOW + GATE_MISSING_MS,
    parks: "approve-wait",
    does: "update-branch",
  },
  見えない別の番号の結び: { runs: [{ ...implemented(), madePr: 19 }], now: LATE, does: "wait" },
};

describe("PR に next:human が付いている間", () => {
  for (const [name, c] of Object.entries(MOVES)) {
    it(`${name}: 起動も、頭の commit の替えも、知らせもしない。Issue の印は残し、枠を使わない`, () => {
      assert.ok(types(decide(c, false)).includes(c.does as "fire"), "印が無ければ動く");
      const p = decide(c, true);
      for (const type of ["fire", "update-branch", "wait", "ready", "labels", "stop-run"] as const)
        assert.ok(!types(p).includes(type), type);
      assert.deepEqual([p.wait, p.job, p.phase], [null, null, c.parks ?? "review-wait"]);
      const facts = types(p).filter((type) => type !== "end-run");
      assert.deepEqual([facts, p.nextAt], [[], null], "台帳の事実だけを書き、起き直さない");
      const runs = c.runs ?? [implemented()];
      assert.equal(heldByAi(ledger(runs), p.phase), true);
      assert.equal(occupies(p, runs), false);
    });
  }

  it("検査が通っても Ready にせず、外すと Ready にする", () => {
    assert.ok(firstOf(decide({ pull: GREEN }, false), "ready"));
    assert.equal(firstOf(decide({ pull: GREEN }, true), "ready"), undefined);
  });

  it("動いている回は降ろさず、枠も使ったままにする", () => {
    const runs = [implemented(), fix(2, { claimedAt: NOW })];
    const fixing = decide({ runs, pull: { ci: FAIL(NOW) } }, true);
    assert.deepEqual([fixing.phase, types(fixing)], ["fixing", []]);
    assert.equal(occupies(fixing, runs), true);

    const pushed = [implemented(), run({ run: 2, job: "rereview", pr: 20, claimedAt: NOW })];
    const moved = decide({ runs: pushed, pull: { headSha: "a2" } }, true);
    assert.deepEqual([types(moved), occupies(moved, pushed)], [["see-head"], true], "新しい頭");

    const opening = [run({ run: 1, job: "implement", requestedAt: T0, aliveAt: T0 + 30 * MIN })];
    const handing = decide({ runs: opening, now: T0 + 32 * MIN }, true);
    assert.deepEqual([handing.phase, types(handing)], ["review-wait", []]);
    assert.equal(occupies(handing, opening), true);
    assert.notEqual(handing.nextAt, null, "終わりを知らせない回を引き取る時刻は残す");

    const taken = decide({ runs: opening, now: T0 + 36 * MIN }, true);
    assert.deepEqual([types(taken), taken.parked], [["end-run", "bind-pr"], true]);
  });

  it("前からある人待ち・回が伝えた問いと失敗・人が付けた札は残す", () => {
    const labels = [...WORKING.slice(0, 1), LABELS.help];
    const waits = [waitRow({ reason: "gate-missing", since: NOW - MIN, sha: "a1" })];
    const gates = { pull: { ...GREEN, gateMissing: ["gate"] }, now: NOW + 9 * HOUR };
    const kept = decide({ ...gates, waits, labels }, true);
    assert.deepEqual([kept.wait, types(kept)], ["gate-missing", []], "動かし直しも止める");

    for (const [end, wait] of [
      ["blocked", "answer"],
      ["failed", "routine-failed"],
      ["fire-mismatch", "fire-mismatch"],
    ] as const) {
      const runs = [implemented(), fix(2, { end, endedAt: NOW })];
      assert.equal(decide({ runs }, true).wait, wait, end);
    }
    const human = decide({ runs: [implemented(), expired(2), expired(3)], labels }, true);
    assert.equal(human.phase, "human-wait");
    assert.equal(firstOf(human, "labels"), undefined, "札を外さない");
  });

  it("マージされた PR と、AI の回が無い PR は、印が残っていても今までどおり", () => {
    for (const c of [
      { pull: { ...READY, state: "merged" as const } },
      { runs: [], pull: GREEN },
      { runs: [run({ run: 1, job: "refine", end: "expired", endedAt: NOW })] },
    ])
      assert.deepEqual(decide(c, true), decide(c, false));
  });

  it("外した後の出し直しは、枠を取り直す", () => {
    const c = { runs: [implemented(), expired(2)] };
    assert.equal(decide({ ...c, slotless: true }, false).phase, "fix-wait");
    assert.equal(fires(decide({ ...c, slotless: true }, true)).length, 0);
  });
});

describe("PR の next:human の読み", () => {
  const sha = "a".repeat(40);
  const repo = { full_name: "o/r" };
  const json = (labels: unknown, draft = true) => ({
    number: 20,
    node_id: "PR_20",
    state: "open",
    draft,
    head: { ref: `claude/issue-${ISSUE}`, sha, repo },
    base: { repo },
    labels,
  });
  const HELD = [{ name: "bug" }, { name: LABELS.human }];

  it("一覧の行から読み、付いたときだけ held を持たせる", () => {
    assert.equal(pickPull([json(HELD)], ISSUE)?.held, true);
    for (const labels of [[], [{ name: "bug" }], undefined, null])
      assert.equal(pickPull([json(labels)], ISSUE)?.held, undefined);
  });

  it("書く直前に読んだ PR に付いていれば、Ready の頼みも、頭の commit を替える頼みも捨てる", () => {
    const ready = { kind: "ready", issue: ISSUE, pr: 20, sha } as const;
    assert.equal(readyCheck(ready, json([])).kind, "go");
    assert.equal(readyCheck(ready, json(HELD)).kind, "stale");
    const update = { kind: "update-branch", issue: ISSUE, pr: 20, sha } as const;
    assert.equal(updateBranchCheck(update, json([], false)), "go");
    assert.equal(updateBranchCheck(update, json(HELD, false)), "stale");
  });
});
