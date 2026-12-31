/** 会話で進めた PR（Issue のブランチでない、App が作った PR）は、土台との衝突だけを直しの回に頼み、通った draft は Ready にする */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { ATTENDED_QUIET_MS, quietAtOf } from "../../src/director/core/attended.ts";
import { applyPlan, emptyLedger } from "../../src/director/core/plan-ledger.ts";
import {
  type Ledger,
  plan,
  type PlanAction,
  type RunRow,
  type WaitRow,
} from "../../src/director/core/plan.ts";
import { LABELS } from "../../src/flow/core/labels.ts";
import {
  CONFLICT_FIX_GAP_MS,
  GATE_CHECKS,
  GATE_MISSING_MS,
  MAX_EXPIRED,
  MAX_FIXES,
  ROUTINE_PR_AUTHOR,
} from "../../src/flow/core/rules.ts";
import type { RunEnd, WaitReason } from "../../src/flow/core/types.ts";
import {
  countedHead,
  maybeReady,
  readAttended,
  readyToReview,
  stillAttended,
} from "../../src/github/core/attended.ts";
import type { Observed, ObservedPull } from "../../src/github/core/observe.ts";

const T0 = Date.UTC(2026, 11, 16);
const PR = 900;
const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);

const pullJson = (over: Record<string, unknown> = {}) => ({
  number: PR,
  state: "open",
  draft: false,
  user: { login: ROUTINE_PR_AUTHOR },
  head: { ref: "someone/thread-x", sha: HEAD, repo: { full_name: "owner/repo" } },
  base: { ref: "main", repo: { full_name: "owner/repo" } },
  labels: [],
  assignees: [{ login: "someone" }],
  mergeable: false,
  mergeable_state: "dirty",
  ...over,
});

const seen = (over: Record<string, unknown> = {}): Observed => {
  const observed = readAttended(pullJson(over));
  assert.ok(observed);
  return observed;
};
const CLEAN = { mergeable: true, mergeable_state: "clean" };
const labelled = (...names: string[]) => ({ labels: names.map((name) => ({ name })) });

const run = (n: number, end: RunEnd | null, sha = OLD): RunRow => ({
  run: n,
  job: "fix",
  owner: null,
  pr: PR,
  sha,
  requestedAt: T0 + n,
  firedAt: T0 + n,
  claimedAt: T0 + n,
  aliveAt: T0 + n,
  end,
  endedAt: end === null ? null : T0 + n,
  madePr: null,
});
const wait = (reason: WaitReason, n: number, sha = HEAD): WaitRow => ({
  reason,
  since: T0 + n,
  labelWrittenAt: T0 + n,
  releasedAt: null,
  labelClearedAt: null,
  run: n,
  sha,
  toldAt: null,
});
const ledger = (runs: RunRow[] = [], waits: WaitRow[] = []): Ledger => ({
  ...emptyLedger(PR),
  runs,
  waits,
});
const NOW = T0 + 1000;
const decideAt = (l: Ledger, o: Observed, now: number) => plan(l, o, now, { room: true });
const decide = (l: Ledger, o: Observed) => decideAt(l, o, NOW);
const fired = (actions: readonly PlanAction[]) =>
  actions.flatMap((a) => (a.type === "fire" ? [{ job: a.job, pr: a.pr, sha: a.sha }] : []));

describe("直しを受け持つ PR", () => {
  it("App が作り、このリポジトリから土台へ向けた PR だけを読む", () => {
    assert.equal(seen().pull?.conflict, true);
    const no: Record<string, Record<string, unknown>> = {
      人の名前: { user: { login: "someone" } },
      fork: { head: { ref: "x", sha: HEAD, repo: { full_name: "stranger/repo" } } },
      積んだPR: { base: { ref: "someone/lower", repo: { full_name: "owner/repo" } } },
      Issueのブランチ: {
        head: { ref: "claude/issue-7", sha: HEAD, repo: { full_name: "owner/repo" } },
      },
      手順書に渡せない名前: {
        head: { ref: "a$(x)", sha: HEAD, repo: { full_name: "owner/repo" } },
      },
    };
    for (const [name, over] of Object.entries(no)) {
      const { pull } = seen(over);
      assert.deepEqual([pull?.attended?.outside, pull?.conflict], [true, false], name);
    }
  });

  it("GitHub が計算中なら、衝突と決めない", () => {
    const { pull } = seen({ mergeable: null, mergeable_state: "unknown" });
    assert.deepEqual([pull?.conflict, pull?.conflictPending], [false, true]);
  });
});

describe("draft を Ready にする", () => {
  const draft = (over: Record<string, unknown> = {}) => seen({ ...CLEAN, draft: true, ...over });
  const go = (o: Observed, l = ledger()) => {
    assert.ok(o.pull);
    const pull = { ...o.pull, attended: { quietAt: null, ready: true } };
    return decide(l, { ...o, pull }).actions.filter((a) => a.type === "ready");
  };

  it("読むのは、開いた・受け持てる・衝突の無い・止める印の無い draft だけ", () => {
    const never = () => false;
    assert.equal(maybeReady(draft(), never), true);
    assert.equal(
      maybeReady(draft(), (sha) => sha === OLD),
      true,
      "前の頭で draft に戻した",
    );
    assert.equal(
      maybeReady(draft(), (sha) => sha === HEAD),
      false,
      "この頭で draft に戻した",
    );
    const no: Record<string, Record<string, unknown>> = {
      もうReady: { draft: false },
      閉じた: { state: "closed" },
      人の名前: { user: { login: "someone" } },
      積んだPR: { base: { ref: "someone/lower", repo: { full_name: "owner/repo" } } },
      衝突: { mergeable: false, mergeable_state: "dirty" },
      計算中: { mergeable: null, mergeable_state: "unknown" },
      止める印: labelled(LABELS.human),
    };
    for (const [name, over] of Object.entries(no)) {
      assert.equal(maybeReady(draft(over), never), false, name);
    }
  });

  it("検査とレビューが頭の commit で通り、変更を求められていないときだけ通す", () => {
    const check = (name: string, conclusion: string | null, slug: string) => ({
      name,
      status: conclusion === null ? "in_progress" : "completed",
      conclusion,
      app: { slug },
    });
    const of = (
      ci: string | null,
      review: string | null,
      reviews: unknown[] = [],
      knownGates?: string[],
    ) =>
      readyToReview(
        {
          checks: {
            check_runs: [
              check("check", ci, "github-actions"),
              check("pr-title", "success", "github-actions"),
              check("pullfrog-approval", review, "pullfrog"),
            ],
          },
          reviews,
          writers: new Set(["writer"]),
          knownGates,
        },
        HEAD,
      );
    const asks = (login: string, sha: string) => ({
      state: "CHANGES_REQUESTED",
      commit_id: sha,
      submitted_at: new Date(T0).toISOString(),
      user: { login },
      author_association: "NONE",
    });
    assert.equal(of("success", "success").ready, true);
    assert.equal(of(null, "success").ready, false);
    assert.equal(of("success", null).ready, false);
    assert.equal(of("failure", "success").ready, false);
    assert.equal(of("success", "failure").ready, false);
    assert.equal(of("success", "success", [asks("writer", HEAD)]).ready, false);
    assert.equal(of("success", "success", [asks("writer", OLD)]).ready, true);
    assert.equal(readyToReview({ writers: new Set() }, HEAD).ready, false, "チェックが無い");
    const gate = GATE_CHECKS[0]!.name;
    const missing = of("success", "success", [], [gate]);
    assert.deepEqual([missing.ready, missing.waiting?.gateMissing], [false, [gate]]);
    assert.equal(of("failure", "success", [], [gate]).waiting, null, "落ちている間は数えない");
  });

  it("その頭の commit を Ready にする", () => {
    assert.deepEqual(go(draft()), [{ type: "ready", issue: PR, pr: PR, sha: HEAD, review: false }]);
  });

  it("直しの回が動いている間・人待ちの札・next:human では Ready にしない", () => {
    assert.deepEqual(go(draft(), ledger([run(1, null, HEAD)])), []);
    assert.deepEqual(go(draft(labelled(LABELS.help))), []);
    assert.deepEqual(go(draft(labelled(LABELS.human))), []);
  });

  it("Ready にできなかった人待ちは、人が Ready にするか頭が替わるまで残す", () => {
    const failed = ledger([], [{ ...wait("ready-failed", 1), run: null }]);
    const kept = decide(failed, draft(labelled(LABELS.help)));
    assert.deepEqual([kept.phase, kept.wait], ["human-wait", "ready-failed"]);
    const done = decide(failed, seen({ ...CLEAN, ...labelled(LABELS.help) }));
    assert.deepEqual([done.phase, done.wait], ["human-driven", null]);
    assert.deepEqual(
      done.actions.flatMap((a) => (a.type === "labels" ? a.remove : [])),
      [LABELS.help],
    );
  });

  it("書く直前に、受け持てる形で止める印が無いことを確かめ直す", () => {
    assert.equal(stillAttended(pullJson()), true);
    assert.equal(stillAttended(pullJson(labelled(LABELS.human))), false);
    assert.equal(stillAttended(pullJson({ user: { login: "someone" } })), false);
    assert.equal(stillAttended(null), false);
  });
});

describe("門のチェックが欠けた draft", () => {
  const HOUR = 60 * 60_000;
  const TELL = 3.75 * HOUR;
  const NEXT = "c".repeat(40);
  const draftOf = (over: Record<string, unknown>, more: Partial<ObservedPull>): Observed => {
    const o = seen({ ...CLEAN, draft: true, ...over });
    assert.ok(o.pull);
    return { ...o, pull: { ...o.pull, ...more } };
  };
  /** 検査とレビューが at に通り、門が欠けている */
  const missing = (at = T0, sha = HEAD, over: Record<string, unknown> = {}) => {
    const passed = { state: "success", completedAt: at } as const;
    return draftOf(over, {
      headSha: sha,
      ci: passed,
      review: passed,
      gateMissing: [GATE_CHECKS[0]!.name],
      attended: { quietAt: null, ready: false },
    });
  };
  const read = (ready: boolean, sha = HEAD, over: Record<string, unknown> = {}) =>
    draftOf(over, { headSha: sha, attended: { quietAt: null, ready } });
  const HELP = labelled(LABELS.help);
  const types = (actions: readonly PlanAction[]) => actions.map((a) => a.type);
  const told = () => {
    const first = applyPlan(ledger(), plan(ledger(), missing(), T0 + 1).actions, T0 + 1);
    const p = plan(first, missing(), T0 + TELL);
    assert.deepEqual([p.phase, p.wait], ["human-wait", "gate-missing"]);
    assert.ok(p.actions.some((a) => a.type === "labels" && a.add.includes(LABELS.help)));
    const l = applyPlan(first, p.actions, T0 + TELL);
    return { ...l, waits: l.waits.map((w) => ({ ...w, labelWrittenAt: T0 + TELL })) };
  };

  it("知らせる時刻まで会話に任せて見直し、頭を替える頼みも Ready も出さない", () => {
    for (const at of [T0 + 1, T0 + GATE_MISSING_MS, T0 + TELL - 1]) {
      const p = plan(ledger(), missing(), at);
      assert.deepEqual([p.phase, p.wait, p.nextAt], ["human-driven", null, T0 + TELL]);
      assert.deepEqual(types(p.actions), ["see-head"]);
    }
  });

  it("1 回だけ知らせ、欠けたまま・検査の途中・衝突の計算中・新しい頭では解かない", () => {
    const l = told();
    const later = T0 + 9 * HOUR;
    const pending = draftOf(HELP, { conflictPending: true, attended: { quietAt: later } });
    const same = [missing(T0, HEAD, HELP), read(false, NEXT, HELP), pending];
    for (const o of [...same, missing(T0 + HOUR, NEXT, HELP)]) {
      const p = plan(l, o, later);
      assert.deepEqual([p.phase, p.wait], ["human-wait", "gate-missing"]);
      assert.ok(types(p.actions).every((t) => t === "see-head"));
    }
  });

  it("門が付いて通れば、解いてラベルを外し、Ready にする", () => {
    const p = plan(told(), read(true, HEAD, HELP), T0 + 5 * HOUR);
    assert.equal(p.phase, "human-driven");
    assert.deepEqual(types(p.actions), ["unwait", "ready", "labels"]);
  });

  it("人が Ready にしたか、同じ頭で draft に戻したら（読まない）、解くだけ", () => {
    const back = draftOf(HELP, {});
    const ready = seen({ ...CLEAN, ...HELP });
    for (const o of [back, ready]) {
      const p = plan(told(), o, T0 + 5 * HOUR);
      assert.deepEqual([p.phase, p.wait], ["human-driven", null]);
      assert.deepEqual(types(p.actions), ["unwait", "labels"]);
    }
  });

  it("人待ちの間に土台と衝突したら、解いて直しに回す", () => {
    const p = decideAt(told(), seen({ draft: true, ...HELP }), T0 + 5 * HOUR);
    assert.equal(p.phase, "fix-wait");
    assert.ok(p.actions.some((a) => a.type === "unwait"));
    assert.equal(fired(p.actions).length, 1);
  });

  it("人がラベルを外したら、人待ちの間に替わった頭も含めて知らせ直さず、その後の新しい頭では数え直す", () => {
    const at = T0 + 9 * HOUR;
    const pushed = plan(told(), missing(T0 + HOUR, NEXT, HELP), at - 1);
    let l = applyPlan(told(), pushed.actions, at - 1);
    for (const now of [at, at + HOUR]) {
      const p = plan(l, missing(T0 + HOUR, NEXT), now);
      assert.deepEqual([p.phase, p.wait, p.nextAt], ["human-driven", null, null]);
      l = applyPlan(l, p.actions, now);
    }
    const again = missing(at + 2 * HOUR, OLD);
    l = applyPlan(l, plan(l, again, at + 2 * HOUR).actions, at + 2 * HOUR);
    assert.equal(plan(l, again, at + 2 * HOUR + TELL).wait, "gate-missing");
  });

  it("知らせた後に閉じて開き直したら、同じ頭でも知らせ直す", () => {
    const at = T0 + 5 * HOUR;
    const shut = plan(told(), seen({ ...CLEAN, ...HELP, draft: true, state: "closed" }), at);
    assert.equal(shut.phase, "done");
    const closed = { ...applyPlan(told(), shut.actions, at), closedAt: at };
    const p = plan(closed, missing(at + HOUR), at + HOUR);
    assert.deepEqual([p.phase, p.wait, p.nextAt], ["human-driven", null, at + HOUR + TELL]);
    assert.equal(plan(closed, missing(at + HOUR), at + HOUR + TELL).wait, "gate-missing");
  });

  it("ほかの人待ちを解いた見直しでは知らせず、次の見直しで知らせる", () => {
    const held = ledger([run(1, "blocked")], [wait("answer", 1, OLD)]);
    const at = T0 + 5 * HOUR;
    const freed = plan(held, missing(T0, HEAD, labelled(LABELS.answer)), at);
    assert.equal(freed.phase, "human-driven");
    assert.ok(freed.nextAt !== null && freed.nextAt > at);
    const next = plan(applyPlan(held, freed.actions, at), missing(), freed.nextAt);
    assert.equal(next.wait, "gate-missing");
  });

  it("next:human では、欠けたままでも知らせない（maybeReady が読まない）", () => {
    const o = seen({ ...CLEAN, draft: true, ...labelled(LABELS.human) });
    assert.equal(
      maybeReady(o, () => false),
      false,
    );
    const p = plan(ledger(), missing(T0, HEAD, labelled(LABELS.human)), T0 + TELL);
    assert.equal(p.wait, null);
  });
});

describe("触るファイルの重なりに数える会話の PR", () => {
  it("App が作った、このリポジトリの、Issue のブランチでない開いた PR。土台とブランチの字は問わない", () => {
    const repo = { full_name: "owner/repo" };
    const counted = (over: Record<string, unknown> = {}) => countedHead(pullJson(over));
    assert.equal(counted(), HEAD);
    assert.equal(counted({ base: { ref: "someone/lower", repo } }), HEAD);
    assert.equal(counted({ head: { ref: "fix.x", sha: HEAD, repo } }), HEAD);
    assert.equal(counted({ user: { login: "someone" } }), null);
    assert.equal(counted({ state: "closed" }), null);
    assert.equal(counted({ head: { ref: "claude/issue-7", sha: HEAD, repo } }), null);
    const fork = { full_name: "stranger/repo" };
    assert.equal(counted({ head: { ref: "x", sha: HEAD, repo: fork } }), null);
    assert.equal(countedHead(null), null);
  });
});

describe("会話で進めた PR の決め方", () => {
  it("衝突していれば、その PR の頭に直しを頼む", () => {
    const p = decide(ledger(), seen());
    assert.equal(p.phase, "fix-wait");
    assert.deepEqual(fired(p.actions), [{ job: "fix", pr: PR, sha: HEAD }]);
  });

  it("衝突していなければ何も書かない（通ったと分からない draft を Ready にしない）", () => {
    const p = decide(ledger(), seen({ ...CLEAN, draft: true }));
    assert.equal(p.phase, "human-driven");
    assert.deepEqual(
      p.actions.map((a) => a.type),
      ["see-head"],
    );
  });

  it("会話が手を離すまで頼まず、その時刻に見直す", () => {
    const quietAt = quietAtOf(T0, NOW - 1);
    assert.equal(quietAt, NOW - 1 + ATTENDED_QUIET_MS);
    const o = seen();
    assert.ok(o.pull);
    const p = decide(ledger(), { ...o, pull: { ...o.pull, attended: { quietAt } } });
    assert.deepEqual(
      [p.phase, p.job, p.nextAt, fired(p.actions)],
      ["human-driven", null, quietAt, []],
    );
  });

  it("next:human が付いた PR は直さない", () => {
    const p = decide(ledger(), seen(labelled(LABELS.human)));
    assert.deepEqual([p.phase, fired(p.actions)], ["human-driven", []]);
  });

  it("同じ頭には 2 度頼まない", () => {
    assert.deepEqual(fired(decide(ledger([run(1, "fixed", HEAD)]), seen()).actions), []);
  });

  it("問いに人が答えたら、同じ頭でも直しを続ける", () => {
    const answered = { ...wait("answer", 1), answeredAt: NOW };
    const p = decide(ledger([run(1, "blocked", HEAD)], [answered]), seen(labelled(LABELS.answer)));
    assert.deepEqual(fired(p.actions), [{ job: "fix", pr: PR, sha: HEAD }]);
  });

  it("衝突が消えたら、人待ちを解き、付けたラベルを外して会話に戻す", () => {
    const p = decide(
      ledger([run(1, "blocked")], [wait("answer", 1, OLD)]),
      seen({ ...CLEAN, ...labelled(LABELS.answer, "area:x") }),
    );
    assert.deepEqual([p.phase, p.wait], ["human-driven", null]);
    assert.deepEqual(
      p.actions.find((a) => a.type === "unwait"),
      { type: "unwait", issue: PR, labelCleared: false },
    );
    assert.deepEqual(
      p.actions.find((a) => a.type === "labels"),
      { type: "labels", issue: PR, add: [], remove: [LABELS.answer] },
    );
  });

  it("人が付けた人待ちの札は、衝突が消えても残す", () => {
    const p = decide(ledger(), seen({ ...CLEAN, ...labelled(LABELS.help) }));
    assert.equal(p.phase, "human-wait");
    assert.ok(!p.actions.some((a) => a.type === "labels"));
  });

  it("直しの回があっても、人が付けた札は外さない（next:human の間も）", () => {
    const removed = (...names: string[]) =>
      decide(ledger([run(1, "fixed")]), seen({ ...CLEAN, ...labelled(...names) })).actions.flatMap(
        (a) => (a.type === "labels" ? a.remove : []),
      );
    assert.deepEqual(removed(LABELS.help), []);
    assert.deepEqual(removed(LABELS.human, LABELS.help), []);
    assert.deepEqual(removed(LABELS.human, LABELS.working), [LABELS.working]);
  });

  it("起動を待つ間に衝突が消えたら、回が無くても state:working を外す", () => {
    const p = decide(ledger(), seen({ ...CLEAN, ...labelled(LABELS.working) }));
    assert.deepEqual(
      p.actions.flatMap((a) => (a.type === "labels" ? a.remove : [])),
      [LABELS.working],
    );
  });

  it("解いた人待ちの消し残しは外し、別の理由で人が付けた札は残す", () => {
    const left = { ...wait("answer", 1, OLD), releasedAt: NOW - 1 };
    const only = decide(
      ledger([run(1, "blocked")], [left]),
      seen({ ...CLEAN, ...labelled(LABELS.answer) }),
    );
    assert.equal(only.phase, "human-driven");
    assert.deepEqual(
      only.actions.find((a) => a.type === "labels"),
      { type: "labels", issue: PR, add: [], remove: [LABELS.answer] },
    );
    const both = decide(
      ledger([run(1, "blocked")], [wait("answer", 1, OLD)]),
      seen({ ...CLEAN, ...labelled(LABELS.answer, LABELS.help) }),
    );
    assert.deepEqual(
      both.actions.flatMap((a) => (a.type === "labels" ? a.remove : [])),
      [LABELS.answer],
    );
  });

  it("期限切れの回は、衝突が残っているときだけ出し直す", () => {
    assert.ok(MAX_EXPIRED > 1);
    const runs = ledger([run(1, "expired", HEAD)]);
    assert.equal(fired(decide(runs, seen()).actions).length, 1);
    const p = decide(runs, seen(CLEAN));
    assert.deepEqual([p.phase, fired(p.actions)], ["human-driven", []]);
  });

  for (const end of ["expired", "fire-failed"] as const) {
    it(`${end} の人待ちを人が解いたら、会話が静かになってから、同じ頭の衝突の直しを頼み直す`, () => {
      const l = ledger([run(1, end, HEAD), run(2, end, HEAD)], [wait(end, 2)]);
      const waiting = decide(l, seen(labelled(LABELS.help)));
      assert.deepEqual([waiting.wait, fired(waiting.actions)], [end, []]);

      const released = decide(l, seen());
      assert.deepEqual([released.phase, released.wait], ["fix-wait", null]);
      assert.deepEqual(fired(released.actions), [{ job: "fix", pr: PR, sha: HEAD }]);

      const o = seen();
      assert.ok(o.pull);
      const quietAt = NOW + ATTENDED_QUIET_MS;
      const talking = decide(l, { ...o, pull: { ...o.pull, attended: { quietAt } } });
      assert.deepEqual([talking.nextAt, talking.wait, fired(talking.actions)], [quietAt, null, []]);
    });
  }

  it("別の PR の上に積み直されたら、動いている回を止め、人待ちを解いて手を離す", () => {
    const stacked = { base: { ref: "someone/lower", repo: { full_name: "owner/repo" } } };
    const running = decide(
      ledger([run(1, null)]),
      seen({ ...stacked, ...labelled(LABELS.working) }),
    );
    assert.equal(running.phase, "human-driven");
    assert.ok(running.actions.some((a) => a.type === "stop-run"));
    assert.ok(running.actions.some((a) => a.type === "end-run" && a.end === "stopped"));
    const waiting = decide(
      ledger([run(1, "blocked")], [wait("answer", 1)]),
      seen({ ...stacked, ...labelled(LABELS.answer) }),
    );
    assert.deepEqual([waiting.phase, waiting.wait], ["human-driven", null]);
    assert.ok(waiting.actions.some((a) => a.type === "unwait"));
    assert.deepEqual(
      waiting.actions.flatMap((a) => (a.type === "labels" ? a.remove : [])),
      [LABELS.answer],
    );
    const queued = decide(ledger(), seen(stacked));
    assert.deepEqual([queued.phase, queued.job, fired(queued.actions)], ["human-driven", null, []]);
  });

  it("閉じた PR は、台帳を閉じる", () => {
    const p = decide(ledger([run(1, "fixed")]), seen({ state: "closed", ...CLEAN }));
    assert.equal(p.phase, "done");
    assert.ok(p.actions.some((a) => a.type === "close"));
  });
});

describe("会話で進めた PR の衝突の直しの数え方", () => {
  it("衝突の直しは、上限の回数を超えても人待ちにせず、前の直しから 1 時間たった時刻に頼む", () => {
    const runs = Array.from({ length: MAX_FIXES + 1 }, (_, i) => ({
      ...run(i + 1, "fixed"),
      conflictOnly: true,
    }));
    const due = T0 + MAX_FIXES + 1 + CONFLICT_FIX_GAP_MS;
    const at = (now: number, quietAt: number | null = null) => {
      const o = seen(labelled(LABELS.working));
      assert.ok(o.pull);
      return decideAt(ledger(runs), { ...o, pull: { ...o.pull, attended: { quietAt } } }, now);
    };
    const early = at(due - 1);
    // 会話が手を離すのを待つ間と同じく、会話に任せる
    assert.deepEqual(
      [early.phase, early.wait, early.nextAt, fired(early.actions)],
      ["human-driven", null, due, []],
    );
    assert.equal(at(due - 1, due - 10).nextAt, due);
    assert.equal(at(due - 1, due + 10).nextAt, due + 10, "会話の 30 分の待ちはそのまま");
    assert.deepEqual(fired(at(due, due + 10).actions), []);
    assert.deepEqual(fired(at(due).actions), [{ job: "fix", pr: PR, sha: HEAD }]);
  });

  it("問いに人が答えた後の続きは、1 時間を待たない。頭が替わってからの衝突は待つ", () => {
    const blocked = { ...run(1, "blocked", HEAD), conflictOnly: true };
    const answered = { ...wait("answer", 1), answeredAt: NOW };
    const o = seen(labelled(LABELS.answer));
    assert.equal(fired(decide(ledger([blocked], [answered]), o).actions).length, 1);
    const pushed = decide(ledger([{ ...blocked, sha: OLD }], [{ ...answered, sha: OLD }]), o);
    assert.deepEqual([fired(pushed.actions), pushed.nextAt], [[], T0 + 1 + CONFLICT_FIX_GAP_MS]);
  });

  it("印の無い回（前の版の行）が上限まであっても、衝突の直しを頼む", () => {
    const runs = Array.from({ length: MAX_FIXES }, (_, i) => run(i + 1, "fixed"));
    const p = decide(ledger(runs), seen());
    assert.deepEqual([p.wait, fired(p.actions)], [null, [{ job: "fix", pr: PR, sha: HEAD }]]);
  });
});
