/**
 * 回の持ち主（Issue #125。core/person.ts）。ログイン名はすべて作り物。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  EMPTY_OWNER,
  login,
  noteOwner,
  ownerOf,
  peopleOf,
  type People,
} from "../../src/core/person.ts";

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
  it("implement:auto・refine（旧ラベル refine:auto も）を付けた出来事は、札を付けたもの", () => {
    for (const label of ["implement:auto", "refine", "refine:auto"]) {
      const p = peopleOf("issues", issuePayload("labeled", { label, author: "dev-c" }));
      assert.deepEqual(p, { sender: "dev-a", assignee: null, author: "dev-c", mark: true }, label);
    }
  });

  it("ほかのラベル（status:ready など）を付けた・外した出来事は、札ではない", () => {
    assert.equal(
      peopleOf("issues", issuePayload("labeled", { label: "status:ready" }))?.mark,
      false,
    );
    assert.equal(
      peopleOf("issues", issuePayload("unlabeled", { label: "implement:auto" }))?.mark,
      false,
    );
  });

  it("札を付けて開いた出来事は、札を付けたもの", () => {
    const p = peopleOf("issues", issuePayload("opened", { labels: ["refine"], sender: "dev-b" }));
    assert.equal(p?.mark, true);
    assert.equal(p?.sender, "dev-b");
  });

  it("担当者は 1 人め。bot・形の合わない名前は読まない。Issue の出来事でなければ null", () => {
    const p = peopleOf(
      "issues",
      issuePayload("labeled", {
        label: "implement:auto",
        sender: "helper[bot]",
        assignees: ["dev-d", "dev-e"],
        author: "-bad-",
      }),
    );
    assert.deepEqual(p, { sender: null, assignee: "dev-d", author: null, mark: true });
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
