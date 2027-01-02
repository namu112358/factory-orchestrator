/**
 * カンバンの列とカード（src/console/core/board.ts）
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { boardOf, type MergedPull } from "../../src/console/core/board.ts";
import type { Review } from "../../src/console/core/standing.ts";
import { WAIT_DEF } from "../../src/flow/core/flow.ts";
import type { SnapshotIssue } from "../../src/flow/core/issue-snapshot.ts";
import { type Phase, PHASES, WAIT_REASONS } from "../../src/flow/core/types.ts";

const issueOf = (over: Partial<SnapshotIssue> = {}): SnapshotIssue => ({
  issue: 1,
  title: "題",
  people: ["dev-a"],
  labels: [],
  phase: null,
  wait: null,
  since: 10,
  blockedBy: 0,
  overlapWith: [],
  linkedHold: null,
  autoSkip: null,
  retry: null,
  parent: null,
  children: null,
  blockers: null,
  ...over,
});
const pullOf = (over: Partial<MergedPull> = {}): MergedPull => ({
  pr: 9,
  merged_at: 50,
  issues: [1],
  title: "PR の題",
  ...over,
});
type Given = {
  mode?: string;
  reviews?: Review[];
  pulls?: [number, number][];
  merged?: MergedPull[];
  today?: number;
};
const board = (
  issues: SnapshotIssue[],
  { mode = "live", reviews = [], pulls = [], merged = [], today = 0 }: Given = {},
) =>
  boardOf(issues, {
    readAt: 40,
    today,
    setting: { mode, autoRefine: true },
    reviews: new Map([[1, reviews]]),
    pulls: new Map(pulls),
    merged,
  });
const cardOf = (over: Partial<SnapshotIssue>, mode = "live") => {
  const { cards, manual } = board([issueOf(over)], { mode });
  assert.equal(cards.length + manual, 1);
  return cards[0] ?? null;
};
const placeOf = (over: Partial<SnapshotIssue>, mode?: string) => {
  const card = cardOf(over, mode);
  return card === null ? null : [card.column, card.role];
};

describe("列と役", () => {
  const LIVE: Record<Phase, [string, string | null] | null> = {
    "refine-wait": ["wait", null],
    refining: ["plan", "plan"],
    "research-wait": ["wait", null],
    researching: ["plan", "plan"],
    "implement-wait": ["wait", null],
    implementing: ["build", "build"],
    "review-wait": ["review", "review"],
    "approve-wait": ["you", "guide"],
    "fix-wait": ["build", null],
    fixing: ["build", "fix"],
    "human-wait": ["you", "guide"],
    "human-driven": null,
    done: null,
  };

  it("どの状態も、決めた列に入るか、列に入らない", () => {
    for (const phase of PHASES) assert.deepEqual(placeOf({ phase }), LIVE[phase], phase);
  });

  it("どの人待ちの理由も、あなたの番に入れ、理由とすることを添える", () => {
    for (const wait of WAIT_REASONS) {
      const card = cardOf({ phase: "human-wait", wait });
      assert.equal(card?.column, "you", wait);
      assert.equal(card.role, "guide", wait);
      assert.equal(card.reason, WAIT_DEF[wait].cause);
      assert.equal(card.todo, WAIT_DEF[wait].todo);
    }
  });

  it("起動しないリポジトリでは、途中のものを元の列に残し、どの状態でも役を無しにする", () => {
    const session = { labels: ["state:working"] };
    for (const mode of ["paused", "shadow"]) {
      for (const phase of PHASES) {
        const [column] = LIVE[phase] ?? [];
        const card = cardOf({ phase }, mode);
        assert.equal(card?.column, column, `${mode} ${phase}`);
        assert.equal(card?.role ?? null, null, `${mode} ${phase}`);
      }
      for (const wait of WAIT_REASONS) {
        const idle = ["fire-failed", "fire-mismatch", "expired"].includes(wait);
        const expected = [idle ? "wait" : "you", null];
        assert.deepEqual(placeOf({ phase: "human-wait", wait }, mode), expected, `${mode} ${wait}`);
      }
      assert.deepEqual(placeOf({ phase: "human-driven", ...session }, mode), ["build", null]);
    }
  });

  it("会話の AI が作業中のものは、状態が無くても実装に入れる", () => {
    for (const phase of ["human-driven", "done", null] as const) {
      const card = placeOf({ phase, labels: ["state:working"] });
      assert.deepEqual(card, ["build", "build"], String(phase));
    }
  });

  it("まだ見直していないものは待ち、実装しない種類は件数だけに入れる", () => {
    assert.deepEqual(placeOf({}), ["wait", null]);
    assert.equal(placeOf({ phase: "implement-wait", labels: ["type:epic"] }), null);
  });

  it("必須の検査を動かし直している間は、Approve 待ちでも検査とレビューに入れる", () => {
    const retry = { tries: 1, nextAt: 99 };
    assert.deepEqual(placeOf({ phase: "approve-wait", retry }), ["review", "review"]);
  });
});

describe("今日マージ", () => {
  const at = (given: Given, over: Partial<SnapshotIssue> = {}) =>
    board([issueOf(over)], given).cards.map((c) => [c.issue, c.pr, c.column, c.title]);
  const done: Review = { phase: "done", wait: null, at: 60 };

  it("閉じた Issue を、控えの題で今日マージに移す", () => {
    const { cards } = board([issueOf({ phase: "approve-wait" })], {
      reviews: [done],
      merged: [pullOf()],
    });
    const merged = { issue: 1, pr: 9, title: "題", column: "merged", role: null, since: 50 };
    const rest = { state: "マージ済み", reason: null, todo: null, parent: null };
    assert.deepEqual(cards, [{ ...merged, ...rest }]);
  });

  it("見直しがまだ無くても、待っていた PR がマージされていれば移す", () => {
    const given: Given = { pulls: [[1, 9]], merged: [pullOf()] };
    for (const phase of ["review-wait", "approve-wait", "fix-wait", "fixing"] as const) {
      assert.deepEqual(at(given, { phase }), [[1, 9, "merged", "題"]], phase);
    }
  });

  it("昨日のマージは、待っていた Issue を列から外すだけで、今日マージには出さない", () => {
    const given: Given = { mode: "paused", pulls: [[1, 9]], merged: [pullOf()] };
    assert.deepEqual(at({ ...given, today: 51 }, { phase: "review-wait" }), []);
    assert.deepEqual(at({ ...given, today: 50 }, { phase: "review-wait" }), [
      [1, 9, "merged", "題"],
    ]);
  });

  it("まだ動いている Issue は、今の列にだけ出す", () => {
    const merged = [pullOf()];
    const working = at({ pulls: [[1, 9]], merged }, { phase: "implementing" });
    assert.deepEqual(working, [[1, 9, "build", "題"]]);
    const next = at({ pulls: [[1, 10]], merged }, { phase: "review-wait" });
    assert.deepEqual(next, [[1, 10, "review", "題"]]);
  });

  it("マージの後に見直しても状態が同じなら、since が古くても今の列に残す", () => {
    for (const phase of ["review-wait", "fixing"] as const) {
      const reviews: Review[] = [{ phase, wait: null, at: 51 }];
      const cards = at({ pulls: [[1, 9]], merged: [pullOf()], reviews }, { phase });
      assert.notEqual(cards[0]?.[2], "merged", phase);
      const listed = at({ pulls: [[1, 9]], merged: [pullOf({ merged_at: 39 })] }, { phase });
      assert.notEqual(listed[0]?.[2], "merged", phase);
    }
  });

  it("人待ちは、どの理由でも、PR がマージされてもあなたの番に残す", () => {
    for (const wait of WAIT_REASONS) {
      const cards = at({ pulls: [[1, 9]], merged: [pullOf()] }, { phase: "human-wait", wait });
      assert.deepEqual(cards, [[1, 9, "you", "題"]], wait);
    }
  });

  it("自動に回らなくなった Issue の PR は、件数にも今日マージにも入れる", () => {
    const issues = [issueOf({ phase: "human-driven" })];
    const { manual, cards } = board(issues, { merged: [pullOf()] });
    assert.equal(manual, 1);
    assert.deepEqual(
      cards.map((c) => c.column),
      ["merged"],
    );
  });

  it("同じ Issue の PR は最後のもの 1 枚にし、Issue の無い PR は PR のカードで出す", () => {
    const merged = [
      pullOf({ pr: 12, merged_at: 80 }),
      pullOf({ pr: 13, merged_at: 70 }),
      pullOf({ pr: 14, issues: [], title: null }),
    ];
    assert.deepEqual(
      board([], { merged }).cards.map((c) => [c.issue, c.pr, c.title]),
      [
        [null, 14, null],
        [1, 12, "PR の題"],
      ],
    );
  });

  it("いくつもの Issue に結んだ PR は、閉じたものへ、無ければ進んでいるものが無いときだけ 1 つに寄せる", () => {
    const epic = issueOf({ issue: 2, labels: ["type:epic"] });
    const both = pullOf({ issues: [1, 2] });
    const mergedIn = (issues: SnapshotIssue[], pull = both) =>
      board(issues, { merged: [pull] })
        .cards.filter((c) => c.column === "merged")
        .map((c) => c.issue);
    assert.deepEqual(mergedIn([epic]), [1]);
    assert.deepEqual(mergedIn([epic, issueOf({ phase: "implementing" })]), []);
    assert.deepEqual(mergedIn([epic, issueOf({ phase: "human-driven" })]), [2]);
    assert.deepEqual(mergedIn([]), [1, 2]);
  });
});

describe("Epic の進みと親", () => {
  const children = { total: 5, completed: 2 };
  const epic = issueOf({ issue: 2, title: "目的", labels: ["type:epic"], children });
  const child = (over: Partial<SnapshotIssue>) => issueOf({ parent: 2, ...over });
  const shown = { issue: 2, title: "目的", ...children, stage: "clear", waits: [] };
  const done: Review = { phase: "done", wait: null, at: 60 };

  it("自動に回っていない Epic も返し、列に入らない子だけを「これから」に数える", () => {
    const { epics, cards } = board([
      epic,
      child({ issue: 3, phase: "human-driven" }),
      child({ issue: 4, phase: "implementing" }),
      issueOf({ issue: 5, phase: "human-driven" }),
    ]);
    assert.deepEqual(epics, [{ ...shown, later: 1 }]);
    assert.deepEqual(
      cards.map((c) => [c.issue, c.parent]),
      [[4, 2]],
    );
  });

  it("子の無い Issue と、数の分からない Issue は、Epic にしない", () => {
    const none = issueOf({ issue: 3, children: { total: 0, completed: 0 } });
    assert.deepEqual(board([none, issueOf()]).epics, []);
  });

  it("マージした直後の子は「これから」に数えず、今日マージのカードに親を付ける", () => {
    const waiting = child({ phase: "review-wait" });
    for (const reviews of [[], [done]]) {
      const given: Given = { pulls: [[1, 9]], merged: [pullOf()], reviews };
      const { epics, cards } = board([epic, waiting], given);
      assert.deepEqual(epics, [{ ...shown, later: 0 }]);
      assert.deepEqual(
        cards.map((c) => [c.column, c.parent]),
        [["merged", 2]],
      );
    }
  });

  it("控えの後に閉じた Epic は返さず、PR がマージされただけなら残す", () => {
    const own = issueOf({ phase: "review-wait", children });
    const given: Given = { pulls: [[1, 9]], merged: [pullOf()] };
    assert.equal(board([own], given).epics.length, 1);
    assert.deepEqual(board([own], { ...given, reviews: [done] }).epics, []);
  });

  it("控えの後に閉じた Issue は、詰まりからも待っている側からも外し、マージされただけなら残す", () => {
    const on = (issue: number) => ({ count: 1, issues: [issue] });
    const issues = [
      issueOf({ phase: "review-wait", blockers: on(7) }),
      issueOf({ issue: 3, blockers: on(1) }),
    ];
    const given: Given = { pulls: [[1, 9]], merged: [pullOf()] };
    assert.deepEqual(board(issues, given).blocks, [
      { issue: 7, title: null, waiting: [1, 3], place: null, state: null, todo: null },
      { issue: 1, title: "題", waiting: [3], place: null, state: "マージ済み", todo: null },
    ]);
    const closed = board(issues, { ...given, reviews: [done] });
    assert.deepEqual([closed.blocks, closed.unknown], [[], []]);
  });

  it("詰まりに、自動に回っていないものも含めて、今の段階とすることを添える", () => {
    const issues = [
      issueOf({ phase: "human-wait", wait: "answer" }),
      issueOf({ issue: 3, phase: "human-driven", labels: ["next:human"] }),
      issueOf({ issue: 4, blockers: { count: 2, issues: [1, 3] } }),
    ];
    const found = board(issues).blocks.map(({ issue, place, todo }) => [issue, place, todo]);
    assert.deepEqual(found.slice(0, 1), [[1, "person", WAIT_DEF.answer.todo]]);
    assert.deepEqual([found[1]?.[1], typeof found[1]?.[2]], ["manual", "string"]);
  });

  it("マージした直後の子は、目的が止まっているかの判定に使わない", () => {
    const merging = child({ phase: "review-wait" });
    const answer = child({ issue: 3, phase: "human-wait", wait: "answer" });
    const stageOf = (given: Given) => board([epic, merging, answer], given).epics[0]?.stage;
    assert.equal(stageOf({}), "clear");
    assert.equal(stageOf({ pulls: [[1, 9]], merged: [pullOf()] }), "stuck");
  });
});
