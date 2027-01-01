/**
 * 管理画面の「Issue の状況」の判定（src/console/core/standing.ts）
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { gateRetryOf, standingOf, withReviews } from "../../src/console/core/standing.ts";
import { WAIT_DEF } from "../../src/flow/core/flow.ts";
import {
  parseRetry,
  parseSnapshot,
  type SnapshotIssue,
} from "../../src/flow/core/issue-snapshot.ts";
import { PHASES, WAIT_REASONS } from "../../src/flow/core/types.ts";

const LIVE = { mode: "live", autoRefine: true };
const READY = ["priority:p2", "risk:minor", "effort:low"];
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

describe("自動に回らない理由", () => {
  const whys = (over: Partial<SnapshotIssue>, setting = LIVE) => standingOf(issueOf(over), setting);

  it("人が進める印だけなら、外し方を案内する", () => {
    const s = whys({ labels: ["next:human", ...READY] });
    assert.equal(s.place, "manual");
    assert.equal(s.reasons.length, 1);
    assert.match(s.reasons[0]!, /next:human/u);
    assert.match(s.todo!, /next:human を外す/u);
  });

  it("見立てが無くても、自動の範囲の外でも、拾われるのを待つ", () => {
    for (const labels of [[], ["risk:severe", "effort:huge"]]) {
      assert.equal(whys({ labels }).place, "waiting", labels.join(","));
    }
  });

  it("実装しない種類は、合図が付いていても始まらない", () => {
    const s = whys({ phase: "implement-wait", labels: ["type:epic", "next:implement"] });
    assert.equal(s.place, "manual");
    assert.match(s.reasons[0]!, /実装しない種類/u);
  });

  it("自動で拾わない設定なら、見立てによらず、頼み方を案内する", () => {
    const s = whys({ labels: ["risk:severe"] }, { mode: "live", autoRefine: false });
    assert.equal(s.reasons.length, 1);
    assert.match(s.todo!, /next:refine/u);
  });

  it("書いた人で拾わなかった理由を出す", () => {
    const outside = whys({ phase: "human-driven", labels: READY, autoSkip: "outside" });
    assert.match(outside.reasons[0]!, /書き込みの権限が無い/u);
    const unverified = whys({ phase: "human-driven", labels: READY, autoSkip: "unverified" });
    assert.match(unverified.reasons[0]!, /確かめられず/u);
  });

  it("拾えるのに見直していなければ待ち、見直した後も人の側なら、合図が無いと出す", () => {
    assert.equal(whys({ labels: READY }).place, "waiting");
    const after = whys({ phase: "human-driven", labels: READY });
    assert.equal(after.place, "manual");
    assert.match(after.reasons[0]!, /着手の合図が無い/u);
  });
});

describe("会話の AI が進めている Issue", () => {
  const session = (labels: string[]) =>
    standingOf(issueOf({ phase: "human-driven", labels: [...READY, ...labels] }), LIVE);

  it("印（state:working）があれば、合図が無いとは出さず、作業中と出す", () => {
    const s = session(["state:working"]);
    assert.equal(s.place, "running");
    assert.equal(s.todo, null);
    assert.match(s.reasons[0]!, /state:working/u);
  });

  it("next:human も付いていれば、人が進めるほうを出す", () => {
    assert.equal(session(["state:working", "next:human"]).place, "manual");
  });
});

describe("台帳に載った Issue", () => {
  it("どの人待ちの理由でも、原因とすることを flow.json の文で出す", () => {
    for (const wait of WAIT_REASONS) {
      const s = standingOf(issueOf({ phase: "human-wait", wait }), LIVE);
      assert.equal(s.place, "person", wait);
      assert.deepEqual(s.reasons, [WAIT_DEF[wait].cause]);
      assert.equal(s.todo, WAIT_DEF[wait].todo);
      assert.deepEqual(s.people, ["dev-a"]);
    }
  });

  it("着手を止めているものを出す。何も無ければ順番待ち", () => {
    const wait = (over: Partial<SnapshotIssue>) =>
      standingOf(issueOf({ phase: "implement-wait", ...over }), LIVE);
    assert.match(wait({ blockedBy: 2 }).reasons[0]!, /前提の Issue が 2 件/u);
    assert.match(wait({ linkedHold: 7 }).todo!, /#7/u);
    assert.match(wait({ overlapWith: [3, 4] }).reasons[0]!, /#3・#4/u);
    assert.match(wait({}).reasons[0]!, /順番/u);
  });

  it("整えの待ちも、実装の待ちと同じに、着手を止めているものを出す", () => {
    const s = standingOf(issueOf({ phase: "refine-wait", blockedBy: 1 }), LIVE);
    assert.equal(s.place, "waiting");
    assert.match(s.reasons[0]!, /前提の Issue が 1 件/u);
  });

  it("調査の待ちは、実装しない種類でも着手の待ちに出す（整えの待ちは人が進める側）", () => {
    const placeOf = (phase: "refine-wait" | "research-wait", mode = "live") =>
      standingOf(issueOf({ phase, labels: ["type:spike"] }), { ...LIVE, mode }).place;
    assert.equal(placeOf("research-wait"), "waiting");
    assert.equal(placeOf("research-wait", "paused"), "waiting");
    assert.equal(placeOf("refine-wait"), "manual");
    const signal = (labels: string[]) => standingOf(issueOf({ phase: null, labels }), LIVE);
    assert.equal(signal(["type:spike", "next:research"]).place, "waiting");
    assert.equal(signal(["type:spike", "next:refine"]).place, "manual");
    const s = standingOf(issueOf({ phase: "research-wait", blockedBy: 1 }), LIVE);
    assert.match(s.reasons[0]!, /前提の Issue が 1 件/u);
  });

  it("PR の結果待ちと直しの待ちは、AI の作業中と言わない", () => {
    const reasonOf = (phase: "review-wait" | "fix-wait") =>
      standingOf(issueOf({ phase }), LIVE).reasons[0]!;
    assert.match(reasonOf("review-wait"), /CI とレビューの結果を待っている/u);
    assert.match(reasonOf("fix-wait"), /直しを起動するのを待っている/u);
  });

  it("終わった後も開いている Issue は、人が進める側に出す", () => {
    const s = standingOf(issueOf({ phase: "done" }), LIVE);
    assert.equal(s.place, "manual");
  });

  it("Approve 待ちは人の番。レビューが要る危険度でなければ、Mergify が進めることもあると出す", () => {
    const approve = (labels: string[]) =>
      standingOf(issueOf({ phase: "approve-wait", labels }), LIVE);
    assert.equal(approve(["risk:severe"]).place, "person");
    assert.match(approve(["risk:severe"]).reasons[0]!, /人のレビューが要る/u);
    assert.equal(approve(["risk:minor"]).place, "person");
    assert.match(approve(["risk:minor"]).reasons[0]!, /Mergify がマージするか/u);
    assert.match(approve(["risk:minor"]).todo!, /PR を開いて/u);
  });

  it("動かしていないリポジトリでは、進行中と起動の失敗を、動かし方のせいと出す。答え待ちは人の番のまま", () => {
    for (const [mode, why] of [
      ["shadow", /「shadow」/u],
      ["paused", /止めている/u],
    ] as const) {
      const setting = { mode, autoRefine: true };
      for (const over of [
        { phase: "implementing" },
        { phase: "human-wait", wait: "fire-failed" },
        { phase: "human-wait", wait: "fire-mismatch" },
      ] as const) {
        const s = standingOf(issueOf(over), setting);
        assert.equal(s.place, "waiting");
        assert.match(s.reasons[0]!, why);
        assert.match(s.todo!, /「running」/u);
      }
      const answer = standingOf(issueOf({ phase: "human-wait", wait: "answer" }), setting);
      assert.equal(answer.place, "person");
    }
  });

  it("止めたリポジトリの、まだ見直していない Issue は、進むと言わない", () => {
    const s = standingOf(issueOf({ labels: READY }), { mode: "paused", autoRefine: true });
    assert.match(s.todo!, /「running」/u);
  });

  it("「shadow」のリポジトリでも見直しはするので、まだ見直していない Issue は、見直しを待つと出す", () => {
    const s = standingOf(issueOf({ labels: READY }), { mode: "shadow", autoRefine: true });
    assert.match(s.reasons[0]!, /まだ見直していない/u);
    assert.equal(s.todo, null);
  });

  it("動かしても始まらない Issue には、動かすよう案内しない", () => {
    const epic = issueOf({ phase: "implement-wait", labels: ["type:epic", "next:implement"] });
    assert.equal(standingOf(epic, { mode: "shadow", autoRefine: true }).place, "manual");
  });

  it("Approve 待ちの PR は、動かしていないリポジトリでも人の番", () => {
    const waiting = issueOf({ phase: "approve-wait" });
    assert.equal(standingOf(waiting, { mode: "shadow", autoRefine: true }).place, "person");
  });

  it("合図が付いているのに人が進めている Issue には、合図が無いと言わない", () => {
    const s = standingOf(issueOf({ phase: "human-driven", labels: ["next:implement"] }), LIVE);
    assert.match(s.reasons[0]!, /合図は付いている/u);
  });

  it("どの状態でも、理由が 1 つ以上ある", () => {
    for (const phase of PHASES) {
      assert.ok(standingOf(issueOf({ phase }), LIVE).reasons.length > 0, phase);
    }
  });
});

describe("待ちの種類", () => {
  const PAUSED = { mode: "paused", autoRefine: true };
  const SHADOW = { mode: "shadow", autoRefine: true };
  const wait = (over: Partial<SnapshotIssue> & { changed?: boolean }, setting = LIVE) =>
    standingOf({ ...issueOf({ phase: "implement-wait" }), ...over }, setting);

  it("待っている文と同じ理由の種類を返し、重なりの相手は番号でも返す", () => {
    const cases = [
      [wait({ blockedBy: 2 }), "blocked", /前提の Issue が 2 件/u],
      [wait({ overlapWith: [3, 4] }), "overlap", /#3・#4/u],
      [wait({ linkedHold: 7 }), "person-pull", /人の PR #7/u],
      [wait({}), "order", /起動の順番/u],
      [wait({}, PAUSED), "stopped", /止めている/u],
      [wait({}, SHADOW), "stopped", /「shadow」/u],
      [wait({ phase: null }, PAUSED), "stopped", /止めている/u],
      [wait({ changed: true }), "unknown", /次の毎時の一覧で分かる/u],
      [wait({ phase: null }), "unknown", /まだ見直していない/u],
    ] as const;
    for (const [standing, hold, reason] of cases) {
      assert.equal(standing.place, "waiting");
      assert.equal(standing.hold, hold);
      assert.match(standing.reasons[0]!, reason);
      assert.deepEqual(standing.overlap_with, hold === "overlap" ? [3, 4] : []);
    }
  });

  it("前提と重なりの両方があれば、文に出した前提のほうだけを返す", () => {
    const s = wait({ blockedBy: 1, overlapWith: [3] });
    assert.match(s.reasons[0]!, /前提の Issue/u);
    assert.equal(s.hold, "blocked");
    assert.deepEqual(s.overlap_with, []);
  });

  it("どの状態と動かし方でも、着手の待ちのときだけ種類が入る", () => {
    for (const setting of [LIVE, PAUSED, SHADOW]) {
      for (const phase of [null, ...PHASES]) {
        const s = wait({ phase, overlapWith: [3] }, setting);
        assert.equal(s.hold !== null, s.place === "waiting", `${setting.mode} ${phase}`);
      }
    }
  });
});

describe("必須の検査の動かし直し", () => {
  const retry = { tries: 2, nextAt: 99 };

  it("Approve 待ちに見えても、人の番にせず、動かし直した回数を出す", () => {
    const s = standingOf(issueOf({ phase: "approve-wait", retry }), LIVE);
    assert.equal(s.place, "running");
    assert.equal(s.todo, null);
    assert.match(s.reasons[0]!, /2 回動かし直した/u);
  });

  it("人待ちと、人のレビューが要る PR は人の番のままで、続けていることを足す", () => {
    for (const over of [
      { phase: "human-wait", wait: "gate-missing" },
      { phase: "approve-wait", labels: ["risk:severe"] },
    ] as const) {
      const s = standingOf(issueOf({ ...over, labels: [...(over.labels ?? [])], retry }), LIVE);
      assert.equal(s.place, "person");
      assert.match(s.reasons[1]!, /2 回動かし直した/u);
    }
  });

  it("動かしていないリポジトリと、直しの間は、次の時刻を出さない", () => {
    const waiting = issueOf({ phase: "approve-wait", retry });
    assert.deepEqual(gateRetryOf(waiting, LIVE), retry);
    assert.equal(gateRetryOf(waiting, { mode: "paused", autoRefine: true }), null);
    assert.equal(gateRetryOf(issueOf({ phase: "fixing", retry }), LIVE), null);
  });

  it("控えの後の見直しで、始まり・次の回・終わりを重ねる", () => {
    const waiting = issueOf({ phase: "approve-wait" });
    const same = { phase: "approve-wait", wait: null } as const;
    const next = { tries: 3, nextAt: 200 };
    assert.deepEqual(withReviews(waiting, [{ ...same, at: 20, retry }])?.retry, retry);
    const moved = [
      { phase: "review-wait", wait: null, at: 20, retry },
      { ...same, at: 30, retry: undefined },
      { ...same, at: 40, retry: next },
    ] as const;
    assert.deepEqual(withReviews(waiting, moved)?.retry, next);
    assert.equal(
      withReviews({ ...waiting, retry }, [{ ...same, at: 20, retry: null }])?.retry,
      null,
    );
    const fixed = [
      { phase: "fixing", wait: null, at: 20 },
      { ...same, at: 30 },
    ] as const;
    assert.deepEqual(withReviews({ ...waiting, retry }, fixed)?.retry, retry);
    const gone = [
      { phase: "implementing", wait: null, at: 20 },
      { ...same, at: 30 },
    ] as const;
    assert.equal(withReviews({ ...waiting, retry }, gone)?.retry, null);
  });

  it("見直しの記録の動きから読む", () => {
    const action = { type: "update-branch", issue: 1, pr: 2, sha: "a", retry };
    assert.deepEqual(parseRetry(JSON.stringify(action)), retry);
    assert.equal(parseRetry('{"type":"gates-settled","issue":1}'), null);
    assert.equal(parseRetry('{"type":"update-branch"}'), undefined, "列から外れた PR の取り込み");
    assert.equal(parseRetry(null), undefined);
    assert.equal(parseRetry("{"), undefined);
  });
});

describe("控えの後の見直し", () => {
  const holds = { blockedBy: 1, overlapWith: [3], linkedHold: 7, autoSkip: "outside" };
  const listed = issueOf({ phase: "implement-wait", ...holds });

  it("同じ状態なら、止めた理由と入った時刻を残す", () => {
    const same = [{ phase: "implement-wait", wait: null, at: 20 }] as const;
    assert.deepEqual(withReviews(listed, same), listed);
  });

  it("状態が変わったら、その時刻からにし、前の理由を捨てる。閉じたら除く", () => {
    const moved = [
      { phase: "implementing", wait: null, at: 20 },
      { phase: "implementing", wait: null, at: 30 },
    ] as const;
    assert.deepEqual(withReviews(listed, moved), {
      ...listed,
      phase: "implementing",
      since: 20,
      blockedBy: 0,
      overlapWith: [],
      linkedHold: null,
      autoSkip: null,
      changed: true,
    });
    const again = withReviews(issueOf(), [{ phase: "implement-wait", wait: null, at: 20 }]);
    assert.match(standingOf(again!, LIVE).reasons[0]!, /次の毎時の一覧で分かる/u);
    const human = withReviews(issueOf({ phase: "implementing", labels: ["next:implement"] }), [
      { phase: "human-driven", wait: null, at: 20 },
    ]);
    assert.equal(standingOf(human!, LIVE).place, "manual");
    assert.deepEqual(standingOf(human!, LIVE).reasons, [
      "一覧の後に、人が進める側へ変わった（理由は、次の毎時の一覧で分かる）",
    ]);
    assert.equal(withReviews(listed, [{ phase: "done", wait: null, at: 20 }]), null);
  });
});

describe("控えの読み取り", () => {
  it("前の版の控え（動かし直しが無い）も読む", () => {
    const { retry: _, ...old } = listedJson();
    const text = JSON.stringify({ autoRefine: true, issues: [old] });
    assert.equal(parseSnapshot(text)?.issues[0]?.retry, null);
  });

  it("親子と前提は、前の版の控えに無くても、形が合わなくても、そこだけを分からないとする", () => {
    const read = (issue: object) =>
      parseSnapshot(JSON.stringify({ autoRefine: true, issues: [issue] }))?.issues[0];
    const { parent: _p, children: _c, blockers: _b, ...old } = listedJson();
    assert.deepEqual(read(old), listedJson());
    assert.deepEqual(read({ ...old, parent: "3", children: [], blockers: { count: 1 } }), {
      ...listedJson(),
    });
    const filled = {
      parent: 3,
      children: { total: 2, completed: 1 },
      blockers: { count: 2, issues: [4] },
    };
    assert.deepEqual(read({ ...old, ...filled }), { ...listedJson(), ...filled });
  });

  it("壊れた控えは無いものとし、知らない状態の名前だけなら、ほかを残す", () => {
    assert.equal(parseSnapshot("{"), null);
    assert.equal(parseSnapshot('{"issues":1}'), null);
    const text = JSON.stringify({ autoRefine: true, issues: [{ ...listedJson(), phase: "new" }] });
    assert.equal(parseSnapshot(text)?.issues[0]?.phase, null);
  });
  const listedJson = () => issueOf({ phase: "implementing" });
});
