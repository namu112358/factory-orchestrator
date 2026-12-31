/**
 * 回の持ち主（core/person.ts）。ログイン名はすべて作り物。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  EMPTY_OWNER,
  handoffOf,
  login,
  noteOwner,
  ownerOf,
  peopleOf,
  placedNow,
  type People,
  unassigned,
} from "../../src/flow/core/person.ts";

const T = Date.UTC(2026, 11, 16, 1, 0, 0);
const MIN = 60_000;

const issuePayload = (
  action: string,
  o: {
    label?: string;
    labels?: string[];
    sender?: string;
    assignees?: string[];
    author?: string;
  } = {},
) => ({
  action,
  issue: {
    number: 7,
    labels: (o.labels ?? []).map((name) => ({ name })),
    assignees: (o.assignees ?? []).map((name) => ({ login: name })),
    user: o.author === undefined ? null : { login: o.author },
  },
  ...(o.label ? { label: { name: o.label } } : {}),
  sender: { login: o.sender ?? "dev-a" },
});

const people = (o: Partial<People> = {}): People => ({
  sender: null,
  assignee: null,
  author: null,
  mark: false,
  ...o,
});

describe("peopleOf（Issue の出来事の人）", () => {
  it("next:implement を付けた出来事は、札を付けたもの。next:refine は数えない", () => {
    for (const label of ["next:implement", "next:refine"]) {
      const p = peopleOf("issues", issuePayload("labeled", { label, author: "dev-c" }));
      const mark = label === "next:implement";
      assert.deepEqual(
        p,
        { sender: "dev-a", assignee: null, author: "dev-c", mark, assignees: [] },
        label,
      );
    }
  });

  it("担当者を付けた・外した出来事は、その人も読む。bot なら読まない", () => {
    const change = (action: string, name: string) =>
      peopleOf("issues", { ...issuePayload(action), assignee: { login: name } })?.change;
    assert.deepEqual(change("assigned", "dev-d"), { login: "dev-d", added: true });
    assert.deepEqual(change("unassigned", "dev-d"), { login: "dev-d", added: false });
    assert.equal(change("assigned", "helper[bot]"), undefined);
    assert.equal(change("labeled", "dev-d"), undefined);
  });

  it("ほかのラベル（next:human など）を付けた出来事と、札を外した出来事は、札ではない", () => {
    assert.equal(peopleOf("issues", issuePayload("labeled", { label: "next:human" }))?.mark, false);
    assert.equal(
      peopleOf("issues", issuePayload("unlabeled", { label: "next:implement" }))?.mark,
      false,
    );
  });

  it("札を付けて開いた出来事は、札を付けたもの", () => {
    const p = peopleOf(
      "issues",
      issuePayload("opened", { labels: ["next:implement"], sender: "dev-b" }),
    );
    assert.equal(p?.mark, true);
    assert.equal(p?.sender, "dev-b");
  });

  it("担当者は、人の 1 人め。bot・形の合わない名前は読まない。Issue の出来事でなければ null", () => {
    const p = peopleOf(
      "issues",
      issuePayload("labeled", {
        label: "next:implement",
        sender: "helper[bot]",
        assignees: ["helper[bot]", "dev-d"],
        author: "-bad-",
      }),
    );
    assert.deepEqual(p, {
      sender: null,
      assignee: "dev-d",
      author: null,
      mark: true,
      assignees: ["helper[bot]", "dev-d"],
    });
    assert.equal(peopleOf("pull_request", issuePayload("opened")), null);
    assert.equal(login("someone[bot]"), null);
    assert.equal(login("Dev-A"), "Dev-A");
  });
});

describe("ownerOf・noteOwner（持ち主の決め方）", () => {
  it("担当者 → 札を最後に付けた人 → 作った人の順", () => {
    assert.equal(ownerOf(null), null);
    assert.equal(ownerOf(EMPTY_OWNER), null);
    const by = { author: "dev-c" };
    let r = noteOwner(EMPTY_OWNER, people(by), T);
    assert.deepEqual(ownerOf(r), { login: "dev-c", source: "author" });
    r = noteOwner(r, people({ ...by, sender: "dev-a", mark: true }), T + MIN);
    assert.deepEqual(ownerOf(r), { login: "dev-a", source: "mark" });
    r = noteOwner(r, people({ ...by, sender: "dev-b", mark: true }), T + 2 * MIN);
    assert.deepEqual(ownerOf(r), { login: "dev-b", source: "mark" }, "最後に付けた人");
    r = noteOwner(r, people({ ...by, assignees: ["helper[bot]"] }), T + 3 * MIN);
    assert.equal(ownerOf(r)?.source, "mark", "担当者が bot だけ");
    r = noteOwner(r, people({ ...by, assignees: ["helper[bot]", "dev-d", "dev-b"] }), T + 4 * MIN);
    assert.deepEqual(ownerOf(r), { login: "dev-d", source: "assignee" }, "人の 1 人め");
  });

  it("付け替えの途中は、付けた・外したの順が入れ替わって届いても、札を付けた人を持ち主にする", () => {
    const placed = ["dev-c", "dev-a"].map((name) => ({ login: name, at: T }));
    const record = { ...EMPTY_OWNER, markedBy: "dev-a", markedAt: T, placed };
    const added = people({
      assignees: ["dev-c", "Dev-A"],
      change: { login: "dev-a", added: true },
    });
    assert.equal(ownerOf(noteOwner(record, added, T))?.login, "dev-a");
    const gone = people({ assignees: ["dev-a"], change: { login: "dev-c", added: false } });
    const late = noteOwner(noteOwner(record, gone, T), added, T);
    assert.equal(ownerOf(late)?.login, "dev-a");
  });

  it("付け替えの後に人が担当者を足したら、人の 1 人めを持ち主にする", () => {
    const placed = [{ login: "dev-a", at: T }];
    const record = { ...EMPTY_OWNER, markedBy: "dev-a", markedAt: T, placed };
    for (const time of [T + MIN, T + 60 * MIN]) {
      const change = { login: "dev-d", added: true };
      const r = noteOwner(record, people({ assignees: ["dev-d", "dev-a"], change }), time);
      assert.equal(ownerOf(r)?.login, "dev-d");
    }
  });

  it("控える前の版が書いた行は、次の出来事まで、札を付けた人を先にする", () => {
    const old = { ...EMPTY_OWNER, markedBy: "dev-a", markedAt: T, assignee: "dev-d", placed: null };
    assert.equal(ownerOf(old)?.login, "dev-a");
    assert.equal(ownerOf(noteOwner(old, people({ assignees: ["dev-d"] }), T))?.login, "dev-d");
  });

  it("札でない出来事・送り手が bot（null）の出来事では、札を付けた人を変えない", () => {
    let r = noteOwner(EMPTY_OWNER, people({ sender: "dev-a", mark: true }), T);
    r = noteOwner(r, people({ sender: "dev-b" }), T + MIN);
    r = noteOwner(r, people({ sender: null, mark: true }), T + 2 * MIN);
    assert.equal(ownerOf(r)?.login, "dev-a");
  });

  it("遅れて届いた古い出来事では、書き直さない", () => {
    let r = noteOwner(EMPTY_OWNER, people({ sender: "dev-a", mark: true, assignee: "dev-d" }), T);
    r = noteOwner(r, people({ sender: "dev-b", mark: true, assignee: null }), T - MIN);
    assert.equal(r.markedBy, "dev-a");
    assert.equal(r.assignee, "dev-d");
  });

  it("作った人が読めない出来事では、前の値を残す。担当者は外れたら外す", () => {
    let r = noteOwner(EMPTY_OWNER, people({ author: "dev-c", assignee: "dev-d" }), T);
    r = noteOwner(r, people({ author: null, assignee: null }), T + MIN);
    assert.equal(r.author, "dev-c");
    assert.equal(r.assignee, null);
    assert.deepEqual(ownerOf(r), { login: "dev-c", source: "author" });
  });
});

describe("noteOwner（仕組みが入れた担当者の控え）", () => {
  const record = { ...EMPTY_OWNER, placed: [{ login: "dev-d", at: T }] };
  const left = (o: Partial<People>, time: number) =>
    noteOwner(record, people({ sender: "dev-x", ...o }), time).placed?.length;
  const added = { change: { login: "Dev-D", added: true } };
  const removed = { change: { login: "Dev-D", added: false } };

  it("自分の書き込みの出来事では残し、後から人が入れ直したら消す", () => {
    assert.equal(left(added, T + 3 * MIN), 1);
    assert.equal(left(added, T + 3 * MIN + 1), 0);
    assert.equal(left({ ...added, sender: null }, T + 60 * MIN), 1, "bot が入れた");
    assert.equal(left({ change: { login: "dev-x", added: true } }, T + 60 * MIN), 1, "ほかの人");
  });

  it("外したら控えは効かない。控える前に外した出来事が遅れて届いても残す", () => {
    const now = (o: Partial<People>, time: number) =>
      placedNow(noteOwner(record, people(o), time).placed).length;
    assert.equal(now(removed, T), 0);
    assert.equal(now(removed, T - 1), 1);
    assert.equal(now({}, T + 60 * MIN), 1, "担当者の出来事でない");
    const back = noteOwner(noteOwner(record, people(removed), T), people(added), T + MIN);
    assert.deepEqual(back.placed, [], "すぐ入れ直した");
  });
});

describe("handoffOf（実装の札を付けた人に担当者を替える）", () => {
  const marked = (o: Partial<People> = {}) =>
    people({ sender: "dev-a", mark: true, assignees: ["dev-d"], ...o });

  const placed = [{ login: "dev-d", at: T }];
  const auto = { ...EMPTY_OWNER, placed };

  it("仕組みが入れた担当者か空なら、付けた人に替える", () => {
    assert.equal(handoffOf(auto, marked(), T, null), "dev-a");
    assert.equal(
      handoffOf(auto, marked({ assignees: ["helper[bot]", "Dev-D"] }), T, null),
      "dev-a",
    );
    assert.equal(handoffOf(EMPTY_OWNER, marked({ assignees: [] }), T, null), "dev-a");
  });

  it("人が明示的に入れた担当者がいるか、担当者が bot だけなら替えない", () => {
    assert.equal(handoffOf(EMPTY_OWNER, marked(), T, null), null);
    assert.equal(handoffOf({ ...auto, placed: null }, marked(), T, null), null, "控えの無い行");
    assert.equal(handoffOf(auto, marked({ assignees: ["dev-d", "dev-x"] }), T, null), null);
    assert.equal(handoffOf(auto, marked({ assignees: ["helper[bot]"] }), T, null), null);
  });

  it("もう担当者の人・bot・札でない出来事・担当者の載っていない出来事では替えない", () => {
    const still: [string, People][] = [
      ["担当者（大文字と小文字は区別しない）", marked({ assignees: ["dev-d", "Dev-A"] })],
      ["bot", marked({ sender: null })],
      ["札でない", marked({ mark: false })],
      ["前の版の出来事", people({ sender: "dev-a", mark: true })],
    ];
    for (const [name, p] of still) assert.equal(handoffOf(auto, p, T, null), null, name);
  });

  it("オーケストレーターが着手の札を書いた時刻に近い札では替えない。離れていれば替える", () => {
    for (const near of [T - 3 * MIN, T, T + 3 * MIN])
      assert.equal(handoffOf(auto, marked(), T, near), null);
    for (const far of [T - 3 * MIN - 1, T + 3 * MIN + 1])
      assert.equal(handoffOf(auto, marked(), T, far), "dev-a");
  });

  it("遅れて届いた古い札では替えない", () => {
    const record = { ...auto, markedBy: "dev-b", markedAt: T };
    assert.equal(handoffOf(record, marked(), T, null), "dev-a");
    assert.equal(handoffOf(record, marked(), T - 1, null), null);
  });
});

describe("unassigned（担当者が空か）", () => {
  const known = { ...EMPTY_OWNER, assignee: "dev-a" };

  it("台帳の新しい出来事を、GitHub から読んだ姿より先にする。bot だけなら空としない", () => {
    assert.equal(unassigned(null, []), true);
    assert.equal(unassigned(EMPTY_OWNER, []), true);
    assert.equal(unassigned(known, []), false);
    assert.equal(unassigned(EMPTY_OWNER, ["dev-a"]), true);
    assert.equal(unassigned(EMPTY_OWNER, ["helper[bot]"]), false);
  });

  it("台帳に担当者の全員があれば、読んだ姿を見ない", () => {
    const of = (assignees: string[]) => noteOwner(EMPTY_OWNER, people({ assignees }), T);
    assert.equal(unassigned(of([]), ["helper[bot]"]), true);
    assert.equal(unassigned(of(["helper[bot]"]), []), false);
  });
});
