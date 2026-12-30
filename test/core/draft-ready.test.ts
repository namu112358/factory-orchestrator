/** draft の PR は、付いたチェックが全部通ったら Ready にする（設定に無いチェックの読み方・会話の PR の期限） */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { applyPlan, emptyLedger } from "../../src/director/core/plan-ledger.ts";
import { type Ledger, plan, type RunRow } from "../../src/director/core/plan.ts";
import { LABELS } from "../../src/flow/core/labels.ts";
import { OUTSIDE_DEADLINE_MS, ROUTINE_PR_AUTHOR } from "../../src/flow/core/rules.ts";
import { readAttended, readyToReview } from "../../src/github/core/attended.ts";
import {
  needsConflictRead,
  observe,
  type Observed,
  type ObservedPull,
  readChecks,
} from "../../src/github/core/observe.ts";
import { DEFAULT_NAMING } from "../../src/repository/core/naming.ts";

const T0 = Date.UTC(2026, 11, 30);
const HOUR = 60 * 60_000;
const HEAD = "a".repeat(40);
const NEXT = "b".repeat(40);
const OWN_APP = ROUTINE_PR_AUTHOR.replace("[bot]", "");

type Of = { slug?: string; min?: number };
/** conclusion が null なら流れている途中 */
const check = (
  name: string,
  conclusion: string | null,
  { slug = "github-actions", min = 0 }: Of = {},
) => ({
  name,
  status: conclusion === null ? "in_progress" : "completed",
  conclusion,
  app: { slug },
  started_at: new Date(T0 + min * 60_000).toISOString(),
  completed_at: conclusion === null ? null : new Date(T0 + (min + 1) * 60_000).toISOString(),
});
type Run = ReturnType<typeof check>;

const NAMED = [check("check", "success"), check("pr-title", "success")];
const REVIEW = check("pullfrog-approval", "success", { slug: "pullfrog" });
const GREEN = [...NAMED, REVIEW];
const read = (runs: Run[], draft = true) =>
  readChecks({ check_runs: runs }, DEFAULT_NAMING, [], draft);

describe("draft の間に数える、設定に無いチェック", () => {
  it("結論ごとの読み方。skipped と neutral は通った、終わっていない・stale はまだ", () => {
    const states: Record<string, string> = {
      success: "success",
      skipped: "success",
      neutral: "success",
      stale: "pending",
      failure: "failure",
      timed_out: "failure",
      cancelled: "cancelled",
      action_required: "action_required",
    };
    for (const [conclusion, state] of Object.entries(states)) {
      assert.equal(read([...GREEN, check("scan", conclusion)]).ci.state, state, conclusion);
    }
    assert.equal(read([...GREEN, check("scan", null)]).ci.state, "pending");
  });

  it("設定の名前とレビュー役の skipped は、今までどおり通ったと読まない", () => {
    const skipped = [check("check", "skipped"), check("pr-title", "success"), REVIEW];
    assert.equal(read(skipped).ci.state, "pending");
    const review = check("pullfrog-approval", "skipped", { slug: "pullfrog" });
    assert.equal(read([...NAMED, review]).review.state, "pending");
  });

  it("Ready の後は数えない", () => {
    for (const conclusion of ["failure", "cancelled", null]) {
      assert.equal(read([...GREEN, check("scan", conclusion)], false).ci.state, "success");
    }
  });

  it("Mergify と、オーケストレーターの App のチェックは、落ちていても待っていても数えない", () => {
    for (const conclusion of ["failure", "action_required", null]) {
      const { ci } = read([
        ...GREEN,
        check("Mergify Merge Protections", conclusion, { slug: "mergify" }),
        check("Mergify Merge Queue", conclusion, { slug: "mergify" }),
        check("merge-approval", conclusion, { slug: OWN_APP }),
      ]);
      assert.equal(ci.state, "success", String(conclusion));
    }
  });

  it("App と名前の組ごとに、いちばん新しく始まったものだけを読む", () => {
    const old = check("scan", "cancelled");
    assert.equal(read([...GREEN, check("scan", "success", { min: 5 }), old]).ci.state, "success");
    const other = check("scan", "success", { min: 5, slug: "other-app" });
    assert.equal(read([...GREEN, old, other]).ci.state, "cancelled", "ほかの App では上書きしない");
  });

  it("いちばん遅く終わった、設定に無いチェックの時刻も completedAt に入れる", () => {
    const { ci } = read([...GREEN, check("scan", "success", { min: 30 })]);
    assert.equal(ci.completedAt, T0 + 31 * 60_000);
  });

  it("題と本文のチェックだけが落ちた（bodyOnly）は、設定に無いチェックも落ちていれば偽", () => {
    const title = [check("check", "success"), check("pr-title", "failure"), REVIEW];
    assert.equal(read(title).bodyOnly, true);
    assert.equal(read([...title, check("scan", "failure")]).bodyOnly, false);
    assert.equal(read([...title, check("scan", "failure")], false).bodyOnly, true);
  });
});

describe("設定の名前がそろわない間の、衝突の読み", () => {
  const pullOf = (runs: Run[], draft = true) =>
    observe({
      issue: { number: 7, state: "open" },
      pulls: [
        {
          number: 20,
          state: "open",
          draft,
          head: { ref: "claude/issue-7", sha: HEAD, repo: { full_name: "o/r" } },
          base: { ref: "main", repo: { full_name: "o/r" } },
        },
      ],
      checks: { check_runs: runs },
      reviews: [],
    })?.pull ?? null;

  it("設定に無いチェックだけが付いた・流れている・落ちた PR で読む", () => {
    for (const conclusion of ["success", null, "failure", "cancelled"]) {
      assert.equal(needsConflictRead(pullOf([check("scan", conclusion)])), true, `${conclusion}`);
    }
    assert.equal(pullOf([check("scan", "success")])?.ci.state, "none", "名前を待つ");
  });

  it("CI が流れている・そろった後に落ちた PR では、今までどおり読まない", () => {
    assert.equal(needsConflictRead(pullOf([check("check", null), check("scan", null)])), false);
    assert.equal(needsConflictRead(pullOf([...GREEN, check("scan", "failure")])), false);
  });
});

describe("会話で進めた PR を Ready にする条件", () => {
  const ready = (runs: Run[]) =>
    readyToReview({ checks: { check_runs: runs }, reviews: [], writers: new Set() }, HEAD);

  it("Issue のブランチの PR と同じく、付いたチェックが全部通ったら Ready にする", () => {
    assert.equal(ready([...GREEN, check("scan", "success")]).ready, true);
    assert.equal(ready([...GREEN, check("scan", "skipped")]).ready, true);
    assert.equal(ready([...GREEN, check("scan", null)]).ready, false);
    assert.equal(ready([...GREEN, check("scan", "failure")]).ready, false);
  });

  it("unfinished は、名前が欠けた・終わらないものがあるとき。落ちたものだけなら立てない", () => {
    const cases: [string, Run[], boolean][] = [
      ["全部通った", GREEN, false],
      ["落ちただけ", [...GREEN, check("scan", "failure")], false],
      ["名前が欠けた", [check("check", "success"), REVIEW], true],
      ["名前が欠けて、ほかが落ちた", [check("check", "failure"), REVIEW], true],
      ["設定に無いチェックが終わらない", [...GREEN, check("scan", null)], true],
      ["落ちたものと、終わらないもの", [...GREEN, check("a", "failure"), check("b", null)], true],
      ["レビュー役が付かない", NAMED, true],
      ["レビュー役が終わらない", [...NAMED, { ...REVIEW, status: "in_progress" }], true],
      ["まとめのジョブを待っている", [check("check-node", "success"), REVIEW], true],
      ["チェックが無い", [], true],
    ];
    for (const [name, runs, unfinished] of cases) {
      assert.equal(ready(runs).unfinished, unfinished, name);
    }
  });
});

/** 頭を替えずに終わった直しの回 */
const fixedAt = (pr: number, at: number): RunRow => ({
  run: 1,
  job: "fix",
  owner: null,
  pr,
  sha: HEAD,
  requestedAt: at,
  firedAt: at,
  claimedAt: at,
  aliveAt: at,
  end: "fixed",
  endedAt: at,
  madePr: null,
});

describe("チェックが付かない・終わらない、会話で進めた draft の PR", () => {
  const PR = 900;
  const HELP = [LABELS.help];
  const seen = (more: Partial<ObservedPull>, labels: string[] = [], over = {}): Observed => {
    const o = readAttended({
      number: PR,
      state: "open",
      draft: true,
      user: { login: ROUTINE_PR_AUTHOR },
      head: { ref: "someone/thread-x", sha: HEAD, repo: { full_name: "o/r" } },
      base: { ref: "main", repo: { full_name: "o/r" } },
      labels: labels.map((name) => ({ name })),
      mergeable: true,
      mergeable_state: "clean",
      ...over,
    });
    assert.ok(o?.pull);
    return { ...o, pull: { ...o.pull, ...more } };
  };
  const waiting = (sha = HEAD, labels: string[] = []) =>
    seen({ headSha: sha, attended: { quietAt: null, ready: false, unfinished: true } }, labels);
  /** 落ちたチェックだけが残っている */
  const failed = (sha = HEAD, labels: string[] = []) =>
    seen({ headSha: sha, attended: { quietAt: null, ready: false, unfinished: false } }, labels);
  const step = (l: Ledger, o: Observed, now: number) => {
    const p = plan(l, o, now, { room: true });
    return { p, next: applyPlan(l, p.actions, now) };
  };
  const written = (l: Ledger, at: number): Ledger => ({
    ...l,
    waits: l.waits.map((w) => ({ ...w, labelWrittenAt: at })),
  });
  const told = (): Ledger => {
    const { next } = step(emptyLedger(PR), waiting(), T0);
    const at = T0 + OUTSIDE_DEADLINE_MS;
    const { p, next: after } = step(next, waiting(), at);
    assert.deepEqual([p.phase, p.wait], ["human-wait", "expired"]);
    return written(after, at);
  };
  const waits = (p: { actions: readonly { type: string }[] }) =>
    p.actions.filter((a) => a.type === "wait").length;

  it("頭の commit を見てから 4 時間は会話に任せ、過ぎたら人待ち expired にする", () => {
    const first = step(emptyLedger(PR), waiting(), T0);
    assert.deepEqual(
      [first.p.phase, first.p.wait, first.p.nextAt],
      ["human-driven", null, T0 + OUTSIDE_DEADLINE_MS],
    );
    const before = step(first.next, waiting(), T0 + OUTSIDE_DEADLINE_MS - 1);
    assert.equal(before.p.wait, null);
    told();
  });

  it("新しい頭が積まれたら、そこから数え直す", () => {
    const first = step(emptyLedger(PR), waiting(), T0);
    const pushed = step(first.next, waiting(NEXT), T0 + 3 * HOUR);
    assert.equal(pushed.p.nextAt, T0 + 3 * HOUR + OUTSIDE_DEADLINE_MS);
  });

  it("落ちたチェックだけなら、期限を過ぎても知らせない", () => {
    const first = step(emptyLedger(PR), waiting(), T0);
    const { p } = step(first.next, failed(), T0 + 9 * HOUR);
    assert.deepEqual([p.phase, p.wait, p.nextAt], ["human-driven", null, null]);
  });

  it("次の見直し・新しい頭・落ちただけでは解かず、知らせ直さない", () => {
    let l = told();
    for (const o of [waiting(HEAD, HELP), waiting(NEXT, HELP), failed(NEXT, HELP)]) {
      const { p, next } = step(l, o, T0 + 20 * HOUR);
      assert.deepEqual([p.phase, p.wait, waits(p)], ["human-wait", "expired", 0]);
      l = next;
    }
  });

  it("付いて全部通れば、解いてラベルを外し、Ready にする", () => {
    const ok = seen({ attended: { quietAt: null, ready: true, unfinished: false } }, HELP);
    const { p } = step(told(), ok, T0 + 5 * HOUR);
    assert.equal(p.phase, "human-driven");
    assert.deepEqual(
      p.actions.map((a) => a.type),
      ["unwait", "ready", "labels"],
    );
  });

  it("人がラベルを外したら、同じ頭では知らせ直さない", () => {
    const { p, next } = step(told(), waiting(), T0 + 5 * HOUR);
    assert.deepEqual([p.phase, p.wait], ["human-driven", null]);
    assert.equal(step(next, waiting(), T0 + 20 * HOUR).p.wait, null);
  });

  it("人待ちの間に土台と衝突したら、解いて直しに回す", () => {
    const conflict = seen({}, HELP, { mergeable: false, mergeable_state: "dirty" });
    const { p } = step(told(), conflict, T0 + 5 * HOUR);
    assert.equal(p.phase, "fix-wait");
    assert.deepEqual(
      p.actions.flatMap((a) => (a.type === "fire" ? [a.job] : [])),
      ["fix"],
    );
  });

  it("next:human では知らせない", () => {
    const { next } = step(emptyLedger(PR), waiting(), T0);
    assert.equal(step(next, waiting(HEAD, [LABELS.human]), T0 + 9 * HOUR).p.wait, null);
  });

  it("閉じて開き直したら、同じ頭でも、開き直した後から数える", () => {
    const { next } = step(emptyLedger(PR), waiting(), T0);
    const shut = step(next, seen({}, [], { state: "closed" }), T0 + HOUR);
    assert.equal(shut.next.closedAt, T0 + HOUR);
    const at = T0 + 9 * HOUR;
    const again = step(shut.next, waiting(), at);
    assert.deepEqual([again.p.wait, again.p.nextAt], [null, at + OUTSIDE_DEADLINE_MS]);
    const later = step(again.next, waiting(), at + HOUR);
    assert.equal(later.p.nextAt, at + OUTSIDE_DEADLINE_MS, "見直すたびに延びない");
    assert.equal(step(later.next, waiting(), at + OUTSIDE_DEADLINE_MS).p.wait, "expired");
  });

  it("チェックを待つ知らせを解いた頭でも、衝突の直しの後に止まった expired は知らせる", () => {
    const freed = step(told(), waiting(), T0 + 5 * HOUR).next;
    const at = T0 + 6 * HOUR;
    const l: Ledger = {
      ...freed,
      runs: [fixedAt(PR, at)],
    };
    const conflict = seen({}, [], { mergeable: false, mergeable_state: "dirty" });
    const { p } = step(l, conflict, at + OUTSIDE_DEADLINE_MS);
    assert.deepEqual([p.phase, p.wait], ["human-wait", "expired"]);
    assert.ok(p.actions.every((a) => a.type !== "wait" || a.unfinished === undefined));
  });

  it("衝突の直しの回から来た expired は、今までどおり、衝突が消えたら検査を待たずに解く", () => {
    const at = T0 + HOUR;
    const l: Ledger = {
      ...emptyLedger(PR),
      waits: [
        {
          reason: "expired",
          since: at,
          labelWrittenAt: at,
          releasedAt: null,
          labelClearedAt: null,
          run: null,
          sha: HEAD,
          toldAt: null,
        },
      ],
    };
    const { p, next } = step(l, waiting(HEAD, HELP), at + HOUR);
    assert.deepEqual([p.phase, p.wait], ["human-driven", null]);
    const due = p.nextAt;
    assert.ok(due !== null);
    assert.equal(step(next, waiting(), due).p.wait, "expired", "チェックを待つ知らせは別に数える");
  });
});
