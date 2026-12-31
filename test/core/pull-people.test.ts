import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { GITHUB_SYNC_MAX_ATTEMPTS } from "../../src/dispatch/core/dispatch.ts";
import {
  assigned,
  awaitingReview,
  firstAssignee,
  lastPusher,
  peopleStep,
  pullPeople,
  type PullPeople,
  reviewSettled,
} from "../../src/dispatch/core/pull-people.ts";

const BOT = "n-factory-orchestrator[bot]";
const people = (o: Partial<PullPeople> = {}): PullPeople => ({
  author: BOT,
  assignees: [],
  requested: [],
  guarded: false,
  ...o,
});

describe("PR の答えの人の欄（pullPeople）", () => {
  it("作者・担当者・頼んだレビュアーを読み、形の合わない行は捨てる", () => {
    const body = {
      user: { login: BOT },
      assignees: [{ login: "maintainer" }, null, { id: 1 }],
      requested_reviewers: [{ login: "someone" }],
    };
    assert.deepEqual(pullPeople(body, "hotl"), {
      author: BOT,
      assignees: ["maintainer"],
      requested: ["someone"],
      guarded: false,
    });
    assert.deepEqual(pullPeople({}, "hotl"), {
      author: null,
      assignees: [],
      requested: [],
      guarded: false,
    });
    assert.equal(pullPeople(null, "hotl"), null);
    const guarded = (text: string) => pullPeople({ body: text }, "hotl")?.guarded;
    assert.equal(guarded("区分: 守りを弱める — 検査を外す"), true);
    assert.equal(guarded("区分: リスクが高い — 判定が変わる"), true);
    assert.equal(guarded("区分:"), true, "ひな形のまま");
    assert.equal(guarded("区分: 小さい — 文言"), false);
    assert.equal(guarded("Fix a typo"), false, "区分を書かないリポジトリ");
  });

  it("慎重型を選ぶと「大きい」「小さい」でも待ち、選んでいなければ待たない", () => {
    const guarded = (kind: string, mode: "behavior" | "hotl" | undefined) =>
      pullPeople({ body: `区分: ${kind} — 理由` }, mode)?.guarded;
    for (const kind of ["大きい", "小さい"]) {
      assert.equal(guarded(kind, "behavior"), true, kind);
      assert.equal(guarded(kind, undefined), false, kind);
    }
  });

  it("支払い先に上限を付けた自律型では、「費用が増える」で持ち主に頼まない", () => {
    const body = { body: "区分: 費用が増える — 理由" };
    assert.equal(pullPeople(body, "hotl")?.guarded, true);
    assert.equal(pullPeople(body, "high-risk")?.guarded, false);
  });
});

describe("担当者とレビューの頼み方（peopleStep）", () => {
  it("危険度が高ければ、持ち主を担当者に足し、レビューを頼む", () => {
    assert.deepEqual(peopleStep({ owner: "someone", review: true }, people()), {
      assign: "someone",
      review: { kind: "request", login: "someone" },
    });
  });

  it("危険度が低ければ（前の版の頼みも）、担当者だけ足す", () => {
    assert.deepEqual(peopleStep({ owner: "someone", review: false }, people()), {
      assign: "someone",
      review: null,
    });
    assert.deepEqual(peopleStep({}, people()), { assign: null, review: null });
  });

  it("危険度が低くても、本文の区分で Approve を待つなら、レビューを頼む", () => {
    assert.deepEqual(peopleStep({ owner: "someone", review: false }, people({ guarded: true })), {
      assign: "someone",
      review: { kind: "request", login: "someone" },
    });
  });

  it("PR の作者が持ち主なら、レビューは頼めない（大文字と小文字は区別しない）", () => {
    assert.deepEqual(
      peopleStep({ owner: "Someone", review: true }, people({ author: "someone" })),
      {
        assign: "Someone",
        review: { kind: "skip", reason: "author" },
      },
    );
  });

  it("持ち主が分からなければ、担当者も足さず、レビューは頼めない", () => {
    assert.deepEqual(peopleStep({ owner: null, review: true }, people()), {
      assign: null,
      review: { kind: "skip", reason: "no-owner" },
    });
  });

  it("もう担当者に付いている・もうレビューを頼んである（Code Owners など）なら、頼み直さない", () => {
    const now = people({ assignees: ["maintainer", "SOMEONE"], requested: ["someone"] });
    assert.deepEqual(peopleStep({ owner: "someone", review: true }, now), {
      assign: null,
      review: { kind: "requested", login: "someone" },
    });
    assert.deepEqual(
      peopleStep({ owner: "someone", review: false }, people({ assignees: ["maintainer"] })),
      { assign: "someone", review: null },
      "人が付けた担当者がいても、持ち主を足す",
    );
  });
});

describe("レビューをもう頼んだか（reviewSettled）", () => {
  const settled = (result: string, attempts = 1) => reviewSettled([{ result, attempts }]);

  it("頼んだ・頼んであった・頼めない人だった・GitHub が断ったなら、頼み直さない", () => {
    for (const result of ["written", "unchanged", "skipped"]) {
      assert.equal(settled(result), true);
      assert.equal(settled(result, GITHUB_SYNC_MAX_ATTEMPTS), true);
    }
    for (const attempts of [1, GITHUB_SYNC_MAX_ATTEMPTS - 1])
      assert.equal(settled("gave-up", attempts), true);
  });

  it("記録が無い・受け直している・受け直しの上限であきらめたなら、頼む", () => {
    assert.equal(reviewSettled([]), false);
    assert.equal(settled("retry"), false);
    assert.equal(settled("gave-up", GITHUB_SYNC_MAX_ATTEMPTS), false);
    const later = { result: "written", attempts: 2 };
    assert.equal(reviewSettled([{ result: "retry", attempts: 1 }, later]), true);
  });
});

it("開いていて draft でないと読めた PR だけ、レビューを頼んでよい（awaitingReview）", () => {
  assert.equal(awaitingReview({ state: "open", draft: false }), true);
  for (const body of [
    { state: "open", draft: true },
    { state: "closed", draft: false },
    { state: "open" },
    null,
  ])
    assert.equal(awaitingReview(body), false);
});

describe("担当者に入ったか（assigned）", () => {
  it("GitHub は付けられない人を黙って外して 201 を返すので、答えの担当者で確かめる", () => {
    assert.equal(assigned({ assignees: [{ login: "Someone" }] }, "someone"), true);
    assert.equal(assigned({ assignees: [{ login: "maintainer" }] }, "someone"), false);
    assert.equal(assigned(undefined, "someone"), false);
  });
});

describe("最後に push した人（lastPusher）", () => {
  const row = (login: string | null, type = "push") => ({
    activity_type: type,
    actor: login === null ? null : { login },
  });

  it("新しい順のいちばん上の人を返し、bot と、push でない出来事と、形の合わない行は飛ばす", () => {
    const list = [
      null,
      row("mergify[bot]", "force_push"),
      row("closer", "branch_deletion"),
      row(null),
      row("someone"),
      row("creator", "branch_creation"),
    ];
    assert.equal(lastPusher(list), "someone");
    assert.equal(lastPusher(list.slice(-1)), "creator");
  });

  it("人の push が無い・読めない答えなら null", () => {
    for (const body of [[], [row("mergify[bot]")], {}, null, undefined])
      assert.equal(lastPusher(body), null);
  });
});

it("Issue の 1 人めの担当者を読み、bot は飛ばす（firstAssignee）", () => {
  const issue = (...names: string[]) => ({ assignees: names.map((login) => ({ login })) });
  assert.equal(firstAssignee(issue("helper[bot]", "someone", "other")), "someone");
  for (const body of [issue(), issue("helper[bot]"), {}, null, undefined])
    assert.equal(firstAssignee(body), null);
});
