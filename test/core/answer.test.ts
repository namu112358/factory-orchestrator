/**
 * 答え待ちを、人の答えのコメントで解く（Issue #615）。答えと見なすコメントの判定と、台帳への書き方と、
 * 同じ仕事の blocked が続いたときの人待ち（answer-loop）
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { answered, applyPlan, emptyLedger } from "../../src/director/core/plan-ledger.ts";
import { plan, type Ledger, type RunRow } from "../../src/director/core/plan.ts";
import { LABELS } from "../../src/flow/core/labels.ts";
import { MAX_BLOCKED } from "../../src/flow/core/rules.ts";
import type { RunEnd } from "../../src/flow/core/types.ts";
import { answererToAsk, isAnswer } from "../../src/github/core/answer.ts";
import {
  githubEventTime,
  githubRecord,
  ignoredReason,
  toTurnEvent,
  writerToAsk,
} from "../../src/github/core/github.ts";
import type { Observed } from "../../src/github/core/observe.ts";
import { readEvent } from "../../src/github/core/schema.ts";

const T = Date.UTC(2026, 11, 19, 1, 0, 0);
const BODY = "答えの文-QW81";

type CommentOptions = {
  action?: string;
  login?: string;
  type?: string;
  association?: string;
  body?: string;
  pr?: boolean;
};

const comment = (o: CommentOptions = {}) => ({
  action: o.action ?? "created",
  issue: {
    number: 7,
    user: { login: "Author" },
    assignees: [{ login: "helper" }],
    labels: [{ name: LABELS.answer }],
    ...(o.pr ? { pull_request: { url: "x" } } : {}),
  },
  comment: {
    id: 900,
    created_at: new Date(T).toISOString(),
    user: { login: o.login ?? "author", type: o.type ?? "User" },
    author_association: o.association ?? "NONE",
    body: o.body ?? BODY,
  },
  sender: { login: o.login ?? "author" },
});

const answers = (o: CommentOptions) => isAnswer("issue_comment", readEvent(comment(o)));

describe("答えと見なすコメント（isAnswer）", () => {
  it("作成者・担当者・持ち主の側の人（OWNER・MEMBER・COLLABORATOR）のコメントは答え", () => {
    assert.equal(answers({ login: "author" }), true, "作成者（大文字と小文字は区別しない）");
    assert.equal(answers({ login: "helper", association: "CONTRIBUTOR" }), true, "担当者");
    for (const association of ["OWNER", "MEMBER", "COLLABORATOR"]) {
      assert.equal(answers({ login: "other", association }), true, association);
    }
  });

  it("Bot・自動コメントの印・権限の無い人・edited・PR へのコメントは答えでない", () => {
    assert.equal(answers({ type: "Bot", association: "OWNER" }), false, "Bot");
    assert.equal(
      answers({ body: "<!-- routines-metrics:questions run=2 -->\n問い", association: "OWNER" }),
      false,
      "問いの印",
    );
    assert.equal(
      answers({ body: "前置き\n<!-- routines-metrics:interactive-note run=3 -->" }),
      false,
      "オーケストレーターの人の番のコメントの印",
    );
    for (const association of ["NONE", "CONTRIBUTOR", "FIRST_TIME_CONTRIBUTOR"]) {
      assert.equal(answers({ login: "stranger", association }), false, association);
    }
    assert.equal(answers({ action: "edited" }), false, "edited");
    assert.equal(answers({ action: "deleted" }), false, "deleted");
    const pr = { ...comment({ pr: true, association: "OWNER" }) };
    pr.issue = { ...pr.issue, labels: [] };
    assert.equal(isAnswer("issue_comment", readEvent(pr)), false, "PR へのコメント");
    assert.equal(isAnswer("issues", readEvent(comment())), false, "issue_comment でない");
  });

  it("答え待ちの札の付いた PR へのコメントは、Issue と同じに答えと数える", () => {
    assert.equal(answers({ pr: true, login: "other", association: "OWNER" }), true);
    assert.equal(answers({ pr: true, login: "stranger" }), false);
    assert.equal(answers({ pr: true, type: "Bot", association: "OWNER" }), false);
  });

  it("本文が読めないコメントは答えにしない", () => {
    const p = comment();
    (p.comment as Record<string, unknown>).body = 5;
    assert.equal(isAnswer("issue_comment", readEvent(p)), false);
  });
});

describe("答えのコメントの出来事", () => {
  it("答えは answered（コメントの番号と書いた時刻）にし、記録にも出来事にも文を入れない", () => {
    const p = comment();
    const time = githubEventTime("issue_comment", p);
    assert.equal(time, T);
    const turn = toTurnEvent("issue_comment", p, time!);
    assert.deepEqual(turn, { issue: 7, event: { type: "answered", commentId: 900, at: T } });
    assert.doesNotMatch(JSON.stringify(turn), /QW81/u);
    assert.doesNotMatch(JSON.stringify(githubRecord("issue_comment", p)), /QW81/u);
    assert.doesNotMatch(JSON.stringify(readEvent(p)), /QW81/u, "読んだ出来事にも文を持たない");
  });

  it("答えでないコメントは、今までどおり見直しの合図にしない", () => {
    assert.equal(toTurnEvent("issue_comment", comment({ type: "Bot" }), T), null);
    assert.equal(toTurnEvent("issue_comment", comment({ login: "stranger" }), T), null);
  });
});

describe("書き込みの権限で確かめる答えの書き手（Issue #782）", () => {
  const unlabeled = (o: CommentOptions) => ({
    ...comment(o),
    issue: { ...comment(o).issue, labels: [] },
  });

  it("作成者・担当者・内の人に見えない人だけを、答え待ちの Issue へのコメントのときに小文字で返す", () => {
    for (const association of ["CONTRIBUTOR", "NONE"]) {
      const p = comment({ login: "Hidden-Member", association });
      assert.equal(answererToAsk("issue_comment", readEvent(p)), "hidden-member", association);
      assert.equal(writerToAsk("issue_comment", p), "hidden-member", association);
      assert.equal(ignoredReason("issue_comment", p), "no-permission", association);
    }
  });

  it("作成者・内の人・Bot・自動コメントの印・答え待ちでない Issue・login の無い書き手には聞かない", () => {
    const cases: [string, unknown][] = [
      ["作成者", comment({ login: "author" })],
      ["MEMBER", comment({ login: "other", association: "MEMBER" })],
      ["Bot", comment({ login: "x[bot]", type: "Bot" })],
      ["印", comment({ login: "x", body: "<!-- routines-metrics:questions run=2 -->" })],
      ["答え待ちでない", unlabeled({ login: "stranger" })],
      ["login が空", comment({ login: "" })],
    ];
    for (const [name, p] of cases) {
      assert.equal(writerToAsk("issue_comment", p), null, name);
    }
    assert.equal(ignoredReason("issue_comment", unlabeled({ login: "stranger" })), null);
  });

  it("権限を確かめた書き手の答えは、答え待ちの Issue へのコメントのときだけ数える", () => {
    const p = readEvent(comment({ login: "stranger" }));
    assert.equal(isAnswer("issue_comment", p), false);
    assert.equal(isAnswer("issue_comment", p, true), true);
    assert.equal(
      isAnswer("issue_comment", readEvent(unlabeled({ login: "stranger" })), true),
      false,
    );
    assert.equal(isAnswer("issue_comment", readEvent(comment({ type: "Bot" })), true), false);
  });

  it("権限があれば answered、聞けなければ聞き直す人を付けた answered、権限が無ければ出来事にしない", () => {
    const p = comment({ login: "Hidden-Member" });
    const answer = { type: "answered", commentId: 900, at: T };
    assert.deepEqual(toTurnEvent("issue_comment", p, T, { writer: true }), {
      issue: 7,
      event: answer,
    });
    assert.deepEqual(toTurnEvent("issue_comment", p, T, { unverified: true }), {
      issue: 7,
      event: { ...answer, verify: "hidden-member" },
    });
    assert.equal(toTurnEvent("issue_comment", p, T, {}), null);
    assert.deepEqual(
      toTurnEvent("issue_comment", comment({ login: "author" }), T, { unverified: true }),
      { issue: 7, event: answer },
      "聞くまでもない答えには付けない",
    );
  });
});

const ISSUE = 7;
const observed = (labels: string[]): Observed => ({
  issue: ISSUE,
  open: true,
  closedAt: null,
  labels,
  assignees: [],
  status: null,
  fields: {},
  pull: null,
});

const run = (n: number, job: RunRow["job"], end: RunEnd | null): RunRow => ({
  run: n,
  job,
  owner: null,
  pr: null,
  sha: null,
  requestedAt: T + n * 10,
  firedAt: T + n * 10,
  claimedAt: T + n * 10,
  aliveAt: null,
  end,
  endedAt: end === null ? null : T + n * 10 + 5,
  madePr: null,
});

/** 回を並べ、plan を 1 回当てた台帳と、その答え */
function after(runs: RunRow[], labels: string[], now = T + 1_000) {
  const ledger: Ledger = { ...emptyLedger(ISSUE), runs };
  const p = plan(ledger, observed(labels), now);
  return { p, ledger: applyPlan(ledger, p.actions, now) };
}

const labelsOf = (p: ReturnType<typeof plan>) =>
  p.actions.find((a) => a.type === "labels") as { add: string[]; remove: string[] } | undefined;

describe("答え待ちの行に答えを書く（answered）", () => {
  const waiting = () => after([run(1, "implement", "blocked")], [LABELS.implement]).ledger;

  it("問いのコメントより後の番号の答えなら書き、答え待ちを解いて同じ仕事を起こす", () => {
    const ledger = waiting();
    const got = answered(
      ledger,
      () => ({ commentId: 800, doneAt: T }),
      { commentId: 900, at: T },
      T + 2_000,
    );
    assert.equal(got.waits.at(-1)?.answeredAt, T + 2_000);
    const p = plan(got, observed([LABELS.implement, LABELS.answer]), T + 3_000);
    assert.equal(p.phase, "implement-wait");
    assert.equal(p.job, "implement");
    assert.deepEqual(labelsOf(p)?.remove, [LABELS.answer]);
  });

  it("問いより前のコメント・答え待ちでないときの答えは書かない（覚えておかない）", () => {
    const ledger = waiting();
    const asked = () => ({ commentId: 900, doneAt: T });
    assert.equal(answered(ledger, asked, { commentId: 850, at: T + 9 }, T + 2_000), ledger);
    assert.equal(answered(ledger, asked, { commentId: 900, at: T + 9 }, T + 2_000), ledger);
    const idle = { ...emptyLedger(ISSUE), runs: [run(1, "implement", null)] };
    assert.equal(answered(idle, asked, { commentId: 950, at: T }, T + 2_000), idle);
  });

  it("問いのコメントの番号が無い回は、終わりを受けた時刻とコメントの時刻を比べる", () => {
    const ledger = waiting();
    const asked = () => ({ commentId: null, doneAt: T + 500 });
    assert.equal(answered(ledger, asked, { commentId: 1, at: T + 400 }, T + 2_000), ledger);
    const got = answered(ledger, asked, { commentId: 1, at: T + 600 }, T + 2_000);
    assert.notEqual(got, ledger);
  });

  it("回の無い答え待ちは、問いを引かず、人待ちに入った時刻とコメントの時刻を比べる", () => {
    const base = waiting();
    const ledger = { ...base, waits: base.waits.map((w) => ({ ...w, run: null })) };
    const since = ledger.waits.at(-1)!.since;
    const asked = () => assert.fail("回の無い行で問いを引いた");
    assert.equal(answered(ledger, asked, { commentId: 1, at: since }, T + 2_000), ledger);
    const got = answered(ledger, asked, { commentId: 1, at: since + 1 }, T + 2_000);
    assert.equal(got.waits.at(-1)?.answeredAt, T + 2_000);
  });

  it("問いの番号も終わりの時刻も無ければ、人待ちに入った時刻とコメントの時刻を比べる", () => {
    const ledger = waiting();
    const since = ledger.waits.at(-1)!.since;
    for (const question of [null, { commentId: null, doneAt: null }]) {
      const asked = () => question;
      assert.equal(answered(ledger, asked, { commentId: 1, at: since }, T + 2_000), ledger);
      const got = answered(ledger, asked, { commentId: 1, at: since + 1 }, T + 2_000);
      assert.equal(got.waits.at(-1)?.answeredAt, T + 2_000);
    }
  });

  it("もう答えが届いていれば、問いを引かず、台帳を変えない", () => {
    const answer = { commentId: 900, at: T + 9_999 };
    const first = answered(waiting(), () => null, answer, T + 2_000);
    assert.equal(first.waits.at(-1)?.answeredAt, T + 2_000);
    const asked = () => assert.fail("答えの届いた行で問いを引いた");
    assert.equal(answered(first, asked, { ...answer, commentId: 901 }, T + 3_000), first);
  });

  it("助けの人待ちには書かない（コメントで解くのは答え待ちだけ）", () => {
    const loop = after(
      [1, 2, 3].map((n) => run(n, "implement", "blocked")),
      [LABELS.implement],
    ).ledger;
    assert.equal(loop.waits.at(-1)?.reason, "answer-loop");
    assert.equal(
      answered(loop, () => ({ commentId: 1, doneAt: T }), { commentId: 9, at: T + 9_999 }, T),
      loop,
    );
  });
});

describe(`同じ仕事が ${MAX_BLOCKED} 回続けて blocked → answer-loop`, () => {
  it("答え待ちでなく助けの人待ち（state:needs-help）にする", () => {
    const { p } = after(
      [1, 2, 3].map((n) => run(n, "implement", "blocked")),
      [LABELS.implement],
    );
    assert.equal(p.wait, "answer-loop");
    assert.deepEqual(labelsOf(p)?.add, [LABELS.help]);
  });

  it("Routine が state:needs-answer を付けて止まっていても、state:needs-help に書き替える", () => {
    const { p } = after(
      [1, 2, 3].map((n) => run(n, "implement", "blocked")),
      [LABELS.implement, LABELS.answer],
    );
    assert.equal(p.wait, "answer-loop");
    assert.deepEqual(labelsOf(p), {
      type: "labels",
      issue: ISSUE,
      add: [LABELS.help],
      remove: [LABELS.answer],
    });
  });

  it("間にほかの終わり方・ほかの仕事の回が挟まれば数え直す", () => {
    const reset = after(
      [
        run(1, "implement", "blocked"),
        run(2, "implement", "expired"),
        run(3, "implement", "blocked"),
        run(4, "implement", "blocked"),
      ],
      [LABELS.implement],
    );
    assert.equal(reset.p.wait, "answer");
    const other = after(
      [run(1, "refine", "blocked"), run(2, "implement", "blocked"), run(3, "implement", "blocked")],
      [LABELS.implement],
    );
    assert.equal(other.p.wait, "answer");
  });

  it("人が answer-loop を解いて続けさせた後は、答え待ちから数え直す", () => {
    const blocked = (count: number) =>
      after(
        Array.from({ length: count }, (_, i) => run(i + 1, "implement", "blocked")),
        [LABELS.implement],
      ).p.wait;
    assert.equal(blocked(MAX_BLOCKED + 1), "answer");
    assert.equal(blocked(MAX_BLOCKED * 2 - 1), "answer");
    assert.equal(blocked(MAX_BLOCKED * 2), "answer-loop");
  });
});
