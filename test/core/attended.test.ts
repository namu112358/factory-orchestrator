/** 会話で進めた PR（Issue のブランチでない、App が作った PR）は、土台との衝突だけを直しの回に頼み、通った draft は Ready にする */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { ATTENDED_QUIET_MS, quietAtOf } from "../../src/director/core/attended.ts";
import { emptyLedger } from "../../src/director/core/plan-ledger.ts";
import {
  type Ledger,
  plan,
  type PlanAction,
  type RunRow,
  type WaitRow,
} from "../../src/director/core/plan.ts";
import { LABELS } from "../../src/flow/core/labels.ts";
import { MAX_EXPIRED, MAX_FIXES, ROUTINE_PR_AUTHOR } from "../../src/flow/core/rules.ts";
import type { RunEnd, WaitReason } from "../../src/flow/core/types.ts";
import {
  maybeReady,
  readAttended,
  readyToReview,
  stillAttended,
} from "../../src/github/core/attended.ts";
import type { Observed } from "../../src/github/core/observe.ts";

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
const decide = (l: Ledger, o: Observed) => plan(l, o, NOW, { room: true });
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
    const of = (ci: string | null, review: string | null, reviews: unknown[] = []) =>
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
    assert.equal(of("success", "success"), true);
    assert.equal(of(null, "success"), false);
    assert.equal(of("success", null), false);
    assert.equal(of("failure", "success"), false);
    assert.equal(of("success", "failure"), false);
    assert.equal(of("success", "success", [asks("writer", HEAD)]), false);
    assert.equal(of("success", "success", [asks("writer", OLD)]), true);
    assert.equal(readyToReview({ writers: new Set() }, HEAD), false, "チェックが無い");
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

  it("上限まで直したら、作り直しを頼まず人待ちにする", () => {
    const runs = Array.from({ length: MAX_FIXES }, (_, i) => run(i + 1, "fixed"));
    const p = decide(ledger(runs), seen());
    assert.deepEqual([p.phase, p.wait, fired(p.actions)], ["human-wait", "fix-limit", []]);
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
