import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { initialState, selectToStart } from "../../src/director/core/gate.ts";
import { DEFAULT_LIMITS } from "../../src/dispatch/core/ports.ts";
import { WIP_LIMIT } from "../../src/flow/core/rules.ts";
import { queueRank } from "../../src/flow/core/triage.ts";
import type { IssueState, Turn } from "../../src/flow/core/types.ts";

const T = Date.UTC(2026, 11, 15, 1, 0, 0);
const MIN = 60_000;
const at = (issue: number, turn: Turn, o: Partial<IssueState> = {}): IssueState => ({
  ...initialState(issue),
  turn,
  ...o,
});
const waiting = (issue: number, since: number) => at(issue, "waiting", { waitingSince: since });

describe("関門（空きの枠）", () => {
  it("人ごとの上限の既定は 3", () => {
    assert.equal(WIP_LIMIT, 3);
    assert.deepEqual(DEFAULT_LIMITS, { perOwner: 3, total: null });
  });

  it("待っている Issue を、番号ではなく待ち始めた順に、空きの数だけ選ぶ", () => {
    const states = [
      at(1, "ai"),
      at(2, "ai"),
      waiting(30, T + 2 * MIN),
      waiting(10, T + 5 * MIN),
      waiting(20, T),
    ];
    assert.deepEqual(selectToStart(states), [20]);
  });

  it("待ち始めが同じなら、番号の小さい順", () => {
    assert.deepEqual(selectToStart([waiting(9, T), waiting(4, T)]), [4, 9]);
  });

  it("作業中（AI の番と、レビュー待ちの外の番）を数え、上限より少ない分だけ選ぶ", () => {
    const four = [
      waiting(11, T),
      waiting(12, T + MIN),
      waiting(13, T + 2 * MIN),
      waiting(14, T + 3 * MIN),
    ];
    assert.deepEqual(selectToStart(four), [11, 12, 13]);
    assert.deepEqual(selectToStart([at(1, "ai"), at(2, "outside"), ...four]), [11]);
    assert.deepEqual(selectToStart([at(1, "ai"), at(2, "outside"), at(3, "ai"), ...four]), []);
  });

  it("Approve 待ち（外の番で passed）・人の番・待ちの番・終わりの番は、何件あっても枠を使わない", () => {
    const approval = Array.from({ length: 10 }, (_, i) => at(100 + i, "outside", { passed: true }));
    assert.deepEqual(
      selectToStart([...approval, at(1, "human"), at(3, "done"), waiting(2, T)]),
      [2],
    );
    // レビュー待ちは数える
    const review = Array.from({ length: 3 }, (_, i) => at(200 + i, "outside"));
    assert.deepEqual(selectToStart([...review, waiting(2, T)]), []);
  });

  it("空きが無ければ選ばない", () => {
    assert.deepEqual(selectToStart([at(1, "ai"), at(2, "ai"), at(3, "ai"), waiting(4, T)]), []);
  });

  it("待ちの番でない Issue は選ばない", () => {
    assert.deepEqual(selectToStart([at(1, "human"), at(2, "outside"), at(3, "done")]), []);
  });
});

describe("人ごとの枠（Issue #125）", () => {
  const owners = (entries: [number, string | null][]) => new Map(entries);

  it("2 人がそれぞれ 4 件ずつ待つと、1 人 3 件ずつ選び、残りは待つ", () => {
    const states = [
      ...[1, 2, 3, 4].map((n) => waiting(n, T + n * MIN)),
      ...[11, 12, 13, 14].map((n) => waiting(n, T + n * MIN)),
    ];
    const who = owners([
      ...[1, 2, 3, 4].map((n): [number, string] => [n, "dev-a"]),
      ...[11, 12, 13, 14].map((n): [number, string] => [n, "dev-b"]),
    ]);
    assert.deepEqual(selectToStart(states, who), [1, 2, 3, 11, 12, 13]);
  });

  it("1 人の枠が埋まっても、もう 1 人の Issue は通す（先に待っていても、枠の埋まった人の Issue は飛ばす）", () => {
    const states = [
      at(1, "ai"),
      at(2, "outside"),
      at(3, "ai"),
      waiting(4, T),
      waiting(11, T + MIN),
    ];
    const who = owners([
      [1, "dev-a"],
      [2, "dev-a"],
      [3, "dev-a"],
      [4, "dev-a"],
      [11, "dev-b"],
    ]);
    assert.deepEqual(selectToStart(states, who), [11]);
  });

  it("ログイン名の大文字と小文字は区別しない。持ち主の分からない Issue は、まとめて 1 人として数える", () => {
    const states = [
      at(1, "ai"),
      at(2, "ai"),
      waiting(3, T),
      waiting(4, T + MIN),
      waiting(5, T + 2 * MIN),
    ];
    const who = owners([
      [1, "Dev-A"],
      [2, "dev-a"],
      [3, "DEV-A"],
      [4, "dev-a"],
      [5, null],
    ]);
    assert.deepEqual(selectToStart(states, who), [3, 5]);
    assert.deepEqual(
      selectToStart([waiting(6, T), waiting(7, T), waiting(8, T), waiting(9, T)]),
      [6, 7, 8],
    );
  });

  it("全体の上限を置くと、人ごとの空きがあっても、全体でそれ以上は選ばない", () => {
    const states = [at(1, "ai"), waiting(2, T), waiting(11, T + MIN), waiting(12, T + 2 * MIN)];
    const who = owners([
      [1, "dev-a"],
      [2, "dev-a"],
      [11, "dev-b"],
      [12, "dev-b"],
    ]);
    assert.deepEqual(selectToStart(states, who, { perOwner: 3, total: 3 }), [2, 11]);
    // 人ごとの上限を替える
    assert.deepEqual(selectToStart(states, who, { perOwner: 1, total: null }), [11]);
  });
});

describe("リファインメントと実装の枠を分ける（Issue #204）", () => {
  const split = { perOwner: 3, total: null, refinePerOwner: { priority: 3, scope: 3 } };
  const refining = (issue: number) => at(issue, "ai", { work: "refine" });
  const refineWait = (issue: number, since: number) =>
    at(issue, "waiting", { waitingSince: since, work: "refine" });
  const who = (issues: number[]) => new Map(issues.map((n): [number, string] => [n, "dev-a"]));

  it("同じ人の実装の枠が 3 本埋まっていても（レビュー待ちの PR を含む）、リファインメントの待ちは起動する", () => {
    const states = [
      at(1, "ai"),
      at(2, "outside"),
      at(3, "ai", { work: "fix" }),
      waiting(4, T),
      refineWait(5, T + MIN),
    ];
    const owners = who([1, 2, 3, 4, 5]);
    assert.deepEqual(selectToStart(states, owners, split), [5]);
    // 分けない（既定）なら、1 つの枠で止まる
    assert.deepEqual(selectToStart(states, owners), []);
  });

  it("リファインメントが 3 本動いているとき、4 本めのリファインメントは待ち、実装の待ちは起動する", () => {
    const states = [refining(1), refining(2), refining(3), refineWait(4, T), waiting(5, T + MIN)];
    const owners = who([1, 2, 3, 4, 5]);
    assert.deepEqual(selectToStart(states, owners, split), [5]);
  });

  it("待ちの順は種類の中で保つ", () => {
    const states = [
      refineWait(10, T + 3 * MIN),
      waiting(20, T + 2 * MIN),
      refineWait(11, T + MIN),
      refineWait(12, T + 4 * MIN),
      refineWait(13, T),
      refineWait(14, T + 5 * MIN),
    ];
    const owners = who([10, 11, 12, 13, 14, 20]);
    assert.deepEqual(selectToStart(states, owners, split), [13, 11, 20, 10]);
  });

  describe("リファインメントの 2 つの列", () => {
    const lanes = { perOwner: 3, total: null, refinePerOwner: { priority: 1, scope: 2 } };
    const scopeWait = (issue: number, since: number) => ({
      ...refineWait(issue, since),
      lane: "scope" as const,
    });

    it("自動の範囲は 2 本・優先度は 1 本まで起動する。空いた枠をもう一方に貸さない", () => {
      const scopes = [scopeWait(1, T), scopeWait(2, T + MIN), scopeWait(3, T + 2 * MIN)];
      const priorities = [refineWait(4, T), refineWait(5, T + MIN)];
      const owners = who([1, 2, 3, 4, 5]);
      assert.deepEqual(selectToStart([...scopes, ...priorities], owners, lanes), [1, 4, 2]);
      assert.deepEqual(selectToStart(scopes, owners, lanes), [1, 2]);
      assert.deepEqual(selectToStart(priorities, owners, lanes), [4]);
    });

    it("自動の範囲の枠が埋まっていても、優先度の待ちは起動する（逆も同じ）", () => {
      const inScope = (issue: number) => ({ ...refining(issue), lane: "scope" as const });
      const owners = who([1, 2, 3, 4]);
      const full = [inScope(1), inScope(2), scopeWait(3, T), refineWait(4, T + MIN)];
      assert.deepEqual(selectToStart(full, owners, lanes), [4]);
      const other = [refining(1), refineWait(2, T), scopeWait(3, T + MIN)];
      assert.deepEqual(selectToStart(other, owners, lanes), [3]);
    });

    it("実装の待ちは、2 つの列の上限ではなく、人ごとの上限で数える", () => {
      const waits = [waiting(1, T), waiting(2, T + MIN), waiting(3, T + 2 * MIN)];
      const states = [...waits, waiting(4, T + 3 * MIN)];
      assert.deepEqual(selectToStart(states, who([1, 2, 3, 4]), lanes), [1, 2, 3]);
    });
  });

  describe("人が急がせた Issue（priority:p0。Issue #616）", () => {
    const urgent = (state: IssueState): IssueState => ({
      ...state,
      rank: queueRank(["priority:p0"], true),
    });
    const owners = who([1, 2, 3, 4, 5, 6, 7]);
    const full = [at(1, "ai"), at(2, "ai"), at(3, "ai")];

    it("直しの後、ほかの実装の先に入る", () => {
      const fix = { ...waiting(6, T + 2 * MIN), work: "fix" as const };
      const states = [waiting(4, T), urgent(waiting(5, T + MIN)), fix];
      assert.deepEqual(selectToStart(states, owners, split), [6, 5, 4]);
    });

    it("枠が埋まっていても 1 本だけ起動する。急がせていなければ待つ", () => {
      const states = [...full, urgent(waiting(4, T)), urgent(waiting(5, T + MIN)), waiting(6, T)];
      assert.deepEqual(selectToStart(states, owners, split), [4]);
      assert.deepEqual(selectToStart([...full, waiting(6, T)], owners, split), []);
    });

    it("予備は種類を合わせて 1 本（実装で使っていれば、リファインメントは枠を超えない）", () => {
      const refines = [refining(4), refining(5), refining(6)];
      const wait = urgent(refineWait(7, T));
      assert.deepEqual(selectToStart([...full, ...refines, wait], owners, split), [7]);
      const spent = [...full, at(8, "ai"), ...refines, wait];
      assert.deepEqual(selectToStart(spent, who([1, 2, 3, 4, 5, 6, 7, 8]), split), []);
    });

    it("種類を分けないときも、超えるのは 1 本だけ", () => {
      const states = [...full, urgent(waiting(4, T)), urgent(waiting(5, T))];
      assert.deepEqual(selectToStart(states, owners), [4]);
    });

    it("全体の上限は超えない", () => {
      const states = [...full, urgent(waiting(4, T))];
      assert.deepEqual(selectToStart(states, owners, { ...split, total: 3 }), []);
    });
  });

  it("全体の上限は、2 つの種類を合わせて数える", () => {
    const states = [at(1, "ai"), refining(2), refineWait(3, T), waiting(4, T + MIN)];
    const owners = who([1, 2, 3, 4]);
    assert.deepEqual(selectToStart(states, owners, { ...split, total: 3 }), [3]);
    assert.deepEqual(selectToStart(states, owners, { ...split, total: 2 }), []);
  });
});

describe("実装の枠では直しの待ちを先に通す（Issue #253）", () => {
  const split = { perOwner: 3, total: null, refinePerOwner: { priority: 3, scope: 3 } };
  const fixWait = (issue: number, since: number) =>
    at(issue, "waiting", { waitingSince: since, work: "fix" });
  const refineWait = (issue: number, since: number) =>
    at(issue, "waiting", { waitingSince: since, work: "refine" });
  const who = (issues: number[]) => new Map(issues.map((n): [number, string] => [n, "dev-a"]));

  it("先に待っていた実装 3 本と後から待った直し 4 本で、空き 3 つなら直しの 3 本を待ち始めの早い順に選ぶ", () => {
    const states = [
      waiting(1, T),
      waiting(2, T + MIN),
      waiting(3, T + 2 * MIN),
      fixWait(14, T + 13 * MIN),
      fixWait(11, T + 10 * MIN),
      fixWait(13, T + 12 * MIN),
      fixWait(12, T + 11 * MIN),
    ];
    const owners = who([1, 2, 3, 11, 12, 13, 14]);
    assert.deepEqual(selectToStart(states, owners, split), [11, 12, 13]);
  });

  it("直しの待ちどうし・実装の待ちどうしは、待ち始めた順（同じ時刻なら番号の小さい順）で選ぶ", () => {
    const states = [
      waiting(6, T + MIN),
      waiting(5, T + MIN),
      waiting(4, T),
      fixWait(9, T + 5 * MIN),
      fixWait(8, T + 3 * MIN),
      fixWait(7, T + 5 * MIN),
    ];
    const limits = { perOwner: 6, total: null };
    assert.deepEqual(selectToStart(states, who([4, 5, 6, 7, 8, 9]), limits), [8, 7, 9, 4, 5, 6]);
  });

  it("refinePerOwner があれば、直しの待ちがあっても、リファインメントの待ちはリファインメントの枠の空きで選ぶ", () => {
    const states = [
      refineWait(1, T),
      refineWait(2, T + MIN),
      refineWait(3, T + 2 * MIN),
      refineWait(4, T + 3 * MIN),
      waiting(5, T),
      fixWait(6, T + 10 * MIN),
      fixWait(7, T + 11 * MIN),
      fixWait(8, T + 12 * MIN),
    ];
    const owners = who([1, 2, 3, 4, 5, 6, 7, 8]);
    const chosen = selectToStart(states, owners, split);
    assert.deepEqual(
      chosen.filter((n) => n <= 4),
      [1, 2, 3],
    );
    assert.deepEqual(
      chosen.filter((n) => n > 4),
      [6, 7, 8],
    );
  });

  it("refinePerOwner が無い（1 つの枠の）ときも、直しの待ちを先に待っていた実装の待ちより先に選ぶ", () => {
    const states = [at(1, "ai"), at(2, "outside"), waiting(3, T), fixWait(4, T + 10 * MIN)];
    assert.deepEqual(selectToStart(states, who([1, 2, 3, 4])), [4]);
    assert.deepEqual(selectToStart(states), [4]);
  });

  it("全体の上限（total）があるときも、直しの待ちが先に全体の枠を取る", () => {
    const states = [
      waiting(1, T),
      waiting(2, T + MIN),
      fixWait(3, T + 10 * MIN),
      fixWait(4, T + 11 * MIN),
    ];
    const owners = new Map<number, string>([
      [1, "dev-a"],
      [2, "dev-b"],
      [3, "dev-c"],
      [4, "dev-d"],
    ]);
    assert.deepEqual(selectToStart(states, owners, { perOwner: 3, total: 2 }), [3, 4]);
    assert.deepEqual(selectToStart(states, owners, { ...split, total: 3 }), [3, 4, 1]);
  });
});
