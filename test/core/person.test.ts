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
  type People,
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
  it("next:implement・next:refine を付けた出来事は、札を付けたもの", () => {
    for (const label of ["next:implement", "next:refine"]) {
      const p = peopleOf("issues", issuePayload("labeled", { label, author: "dev-c" }));
      assert.deepEqual(
        p,
        { sender: "dev-a", assignee: null, author: "dev-c", mark: true, assignees: [] },
        label,
      );
    }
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
      issuePayload("opened", { labels: ["next:refine"], sender: "dev-b" }),
    );
    assert.equal(p?.mark, true);
    assert.equal(p?.sender, "dev-b");
  });

  it("担当者は 1 人め。bot・形の合わない名前は読まない。Issue の出来事でなければ null", () => {
    const p = peopleOf(
      "issues",
      issuePayload("labeled", {
        label: "next:implement",
        sender: "helper[bot]",
        assignees: ["dev-d", "helper[bot]"],
        author: "-bad-",
      }),
    );
    assert.deepEqual(p, {
      sender: null,
      assignee: "dev-d",
      author: null,
      mark: true,
      assignees: ["dev-d", "helper[bot]"],
    });
    assert.equal(peopleOf("pull_request", issuePayload("opened")), null);
    assert.equal(login("someone[bot]"), null);
    assert.equal(login("Dev-A"), "Dev-A");
  });
});

describe("ownerOf・noteOwner（持ち主の決め方）", () => {
  it("札を最後に付けた人 → 担当者 → 作った人の順", () => {
    assert.equal(ownerOf(null), null);
    assert.equal(ownerOf(EMPTY_OWNER), null);
    let r = noteOwner(EMPTY_OWNER, people({ author: "dev-c" }), T);
    assert.deepEqual(ownerOf(r), { login: "dev-c", source: "author" });
    r = noteOwner(r, people({ assignee: "dev-d", author: "dev-c" }), T + MIN);
    assert.deepEqual(ownerOf(r), { login: "dev-d", source: "assignee" });
    r = noteOwner(r, people({ sender: "dev-a", mark: true, author: "dev-c" }), T + 2 * MIN);
    assert.deepEqual(ownerOf(r), { login: "dev-a", source: "mark" });
    r = noteOwner(r, people({ sender: "dev-b", mark: true, author: "dev-c" }), T + 3 * MIN);
    assert.deepEqual(ownerOf(r), { login: "dev-b", source: "mark" }, "最後に付けた人");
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

describe("handoffOf（着手の札を付けた人に担当者を替える）", () => {
  const marked = (o: Partial<People> = {}) =>
    people({ sender: "dev-a", mark: true, assignees: ["dev-d"], ...o });

  it("担当者でない人が付けたら、その人に替える。担当者がいなくても、その人にする", () => {
    assert.deepEqual(handoffOf(EMPTY_OWNER, marked(), T, null), {
      login: "dev-a",
      from: ["dev-d"],
    });
    assert.deepEqual(handoffOf(EMPTY_OWNER, marked({ assignees: [] }), T, null), {
      login: "dev-a",
      from: [],
    });
  });

  it("もう担当者の人・bot・札でない出来事・担当者の載っていない出来事では替えない", () => {
    const still: [string, People][] = [
      ["担当者（大文字と小文字は区別しない）", marked({ assignees: ["dev-d", "Dev-A"] })],
      ["bot", marked({ sender: null })],
      ["札でない", marked({ mark: false })],
      ["前の版の出来事", people({ sender: "dev-a", mark: true })],
    ];
    for (const [name, p] of still) assert.equal(handoffOf(EMPTY_OWNER, p, T, null), null, name);
  });

  it("オーケストレーターが着手の札を書いた時刻に近い札では替えない。離れていれば替える", () => {
    for (const near of [T - 3 * MIN, T, T + 3 * MIN])
      assert.equal(handoffOf(EMPTY_OWNER, marked(), T, near), null);
    for (const far of [T - 3 * MIN - 1, T + 3 * MIN + 1])
      assert.equal(handoffOf(EMPTY_OWNER, marked(), T, far)?.login, "dev-a");
  });

  it("前に札を付けた人も外してよい。遅れて届いた古い札では替えない", () => {
    const record = { ...EMPTY_OWNER, markedBy: "dev-b", markedAt: T };
    assert.deepEqual(handoffOf(record, marked(), T, null)?.from, ["dev-d", "dev-b"]);
    assert.deepEqual(handoffOf(record, marked({ assignees: ["DEV-B"] }), T, null)?.from, ["DEV-B"]);
    assert.equal(handoffOf(record, marked(), T - 1, null), null);
  });
});
