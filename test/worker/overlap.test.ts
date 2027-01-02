/**
 * 触るファイルが重なる仕事が動いている間は、実装に着手しない（Issue #763）。値はすべて作り物。
 */
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ATTENDED_HEAD_MS, ATTENDED_PULL_MS } from "../../src/director/core/overlap.ts";
import type { Director } from "../../src/director/director.ts";
import { ROUTINE_PR_AUTHOR } from "../../src/flow/core/rules.ts";
import { deliver, opened } from "./support/attended.ts";
import { Factory } from "./support/factory.ts";
import type { FakePull } from "./support/fake-github.ts";
import {
  approvable,
  checks,
  fires,
  GO,
  implemented,
  label,
  poke,
  PR,
  pullOf,
  SHA,
  sweepOver,
} from "./support/plan-flow.ts";
import { clearRecords, leave } from "./support/records.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

const estimate = (...paths: string[]) =>
  `## 目的\n\n試し\n\n## 触るファイルの見積もり\n\n${paths.map((p) => `- \`${p}\`（直す）`).join("\n")}\n`;

const filesReads = (f: Factory, pr: number) =>
  f.github.calls.filter((c) => c.path.endsWith(`/pulls/${pr}/files`)).length;

/** A（9701）の PR がレビュー待ちで開いている。B（9702）は A と重なり、C（9703）は重ならない */
async function scene(f: Factory, bEstimate = ["src/a.ts"]): Promise<void> {
  f.extraVars = { WIP_LIMIT_PER_OWNER: "2" };
  f.github.bodies.set(9701, estimate("src/a.ts", "test/a.test.ts"));
  await implemented(f, 9701);
  f.github.bodies.set(9702, estimate(...bEstimate));
  f.github.bodies.set(9703, estimate("src/z.ts"));
  await label(f, 9702, GO);
  await f.settle();
  await label(f, 9703, GO);
  await f.settle();
}

describe("触るファイルの重なりで、実装の着手を待たせる", () => {
  it("動いている Issue の見積もりと重なる待ちは起動しない。理由は /state の overlapWith。重ならない待ちは、止めた待ちに枠をふさがれずに起動する", async () => {
    const f = await Factory.create("live");
    await scene(f);
    expect(fires(f, 9702)).toHaveLength(0);
    expect(await f.planOf(9702)).toMatchObject({
      phase: "implement-wait",
      turn: "waiting",
      overlapWith: [9701],
    });
    // 枠は 2（A が 1 つ使う）。止めた B が先に待っていても、C が残りの 1 つを使う
    expect(fires(f, 9703)).toHaveLength(1);
    expect(await f.planOf(9703)).toMatchObject({ turn: "ai", overlapWith: null });
  });

  it("重なっていた PR がマージされたら、止めていた待ちを見直して起動する", async () => {
    const f = await Factory.create("live");
    await scene(f);
    expect(fires(f, 9702)).toHaveLength(0);
    const pull = pullOf(f, 9701);
    if (pull) {
      pull.state = "closed";
      pull.mergedAt = new Date().toISOString();
    }
    await poke(f, 9701);
    await f.settle();
    expect(fires(f, 9702)).toHaveLength(1);
    expect(await f.planOf(9702)).toMatchObject({ turn: "ai", overlapWith: null });
  });

  it("待ちが現れたら、開いた PR の変更ファイルを頭ごとに 1 回読み、見積もりより先に使う。重ならなければ起動する", async () => {
    const f = await Factory.create("live");
    f.github.files.set(PR(9701), [{ filename: "src/a.ts", status: "modified" }]);
    await scene(f, ["test/a.test.ts"]);
    expect(filesReads(f, PR(9701))).toBe(1);
    expect(fires(f, 9702), "PR は test/a.test.ts を触らないので起動する").toHaveLength(1);
    // 同じ頭では読み直さない
    await poke(f, 9701);
    await f.settle();
    expect(filesReads(f, PR(9701))).toBe(1);
  });

  it("待ちが無ければ、PR の変更ファイルを読まない", async () => {
    const f = await Factory.create("live");
    f.github.bodies.set(9704, estimate("src/a.ts"));
    await implemented(f, 9704);
    await poke(f, 9704);
    await f.settle();
    expect(filesReads(f, PR(9704))).toBe(0);
  });

  it("見積もりの無い待ちは止めない", async () => {
    const f = await Factory.create("live");
    f.github.bodies.set(9705, estimate("src/a.ts"));
    await implemented(f, 9705);
    await label(f, 9706, GO);
    await f.settle();
    expect(fires(f, 9706)).toHaveLength(1);
  });

  it("PLAN_OVERLAP_GATE が false なら、重なっても止めない", async () => {
    const f = await Factory.create("live");
    f.extraVars = { PLAN_OVERLAP_GATE: "false" };
    f.github.bodies.set(9707, estimate("src/a.ts"));
    await implemented(f, 9707);
    f.github.bodies.set(9708, estimate("src/a.ts"));
    await label(f, 9708, GO);
    await f.settle();
    expect(fires(f, 9708)).toHaveLength(1);
  });
  it("動いている側の Issue が読めなくなった（not-found）ら、動いている側から外し、止めていた待ちを見直して起動する", async () => {
    const f = await Factory.create("live");
    await scene(f);
    expect(fires(f, 9702)).toHaveLength(0);
    f.extraVars = { WIP_LIMIT_PER_OWNER: "3" };
    f.github.labels.delete(9701);
    await poke(f, 9701);
    await f.settle();
    expect(fires(f, 9702)).toHaveLength(1);
    expect(await f.planOf(9702)).toMatchObject({ turn: "ai", overlapWith: null });
  });

  it("実装の待ちが現れたら、変更ファイルをまだ読んでいない開いた PR の Issue に読ませ、次の見直しで重なりに数える", async () => {
    const f = await Factory.create("live");
    f.extraVars = { WIP_LIMIT_PER_OWNER: "1" };
    // A は見積もりの無い PR（人の PR や、見積もりの前にリファインメントした Issue）
    await implemented(f, 9721);
    f.github.files.set(PR(9721), [{ filename: "src/a.ts", status: "modified" }]);
    f.github.bodies.set(9722, estimate("src/a.ts"));
    await label(f, 9722, GO);
    await f.settle();
    expect(filesReads(f, PR(9721)), "B が待ちに入った合図で A を見直して読む").toBe(1);
    expect(fires(f, 9722), "枠が埋まっている").toHaveLength(0);
    f.extraVars = { WIP_LIMIT_PER_OWNER: "2" };
    await poke(f, 9722);
    await f.settle();
    expect(fires(f, 9722)).toHaveLength(0);
    expect(await f.planOf(9722)).toMatchObject({ turn: "waiting", overlapWith: [9721] });
  });
});

const HOUR = 3_600_000;

/** 会話の PR が、待ちの見積もりと同じファイルを触って開いている */
async function talk(f: Factory, pr: number, over: Partial<FakePull> = {}): Promise<FakePull> {
  f.github.files.set(pr, [{ filename: "src/a.ts", status: "modified" }]);
  checks(f, over.sha ?? SHA(pr), "success");
  const pull = await opened(f, pr, over);
  await f.settle();
  return pull;
}

/** 見積もりのある Issue に、実装の合図を付ける */
async function wants(f: Factory, issue: number, ...paths: string[]): Promise<void> {
  f.github.bodies.set(issue, estimate(...(paths.length > 0 ? paths : ["src/a.ts"])));
  await label(f, issue, GO);
  await f.settle();
}

async function push(f: Factory, pull: FakePull, over: Partial<FakePull>): Promise<void> {
  Object.assign(pull, over);
  await deliver(f, pull);
  await f.settle();
}

async function hourly(f: Factory): Promise<void> {
  await f.cron();
  await f.settle();
}

const heldBy = async (f: Factory, issue: number) => (await f.planOf(issue))?.overlapWith;

describe("会話で進めた PR の触るファイルも、重なりに数える", () => {
  it("重なる実装だけを待たせ、閉じた出来事で GitHub の PR を読まずに起動する", async () => {
    const f = await Factory.create("live");
    f.extraVars = { WIP_LIMIT_PER_OWNER: "3" };
    const pull = await talk(f, 7201);
    await wants(f, 9731);
    await wants(f, 9732, "src/z.ts");
    expect(fires(f, 9731)).toHaveLength(0);
    expect(await heldBy(f, 9731)).toEqual([7201]);
    expect(fires(f, 9732)).toHaveLength(1);
    expect(await f.planOf(7201), "台帳に行を作らない").toBeUndefined();

    const reads = f.github.calls.filter((c) => c.path.endsWith("/pulls/7201")).length;
    pull.state = "closed";
    await deliver(f, pull, "closed");
    await f.settle();
    expect(fires(f, 9731)).toHaveLength(1);
    expect(f.github.calls.filter((c) => c.path.endsWith("/pulls/7201"))).toHaveLength(reads);
  });

  it("閉じた出来事が届かなくても、毎時の見直しで待ちが解ける（閉じた・見つからない）", async () => {
    const f = await Factory.create("live");
    f.extraVars = { WIP_LIMIT_PER_OWNER: "3" };
    const closed = await talk(f, 7202);
    f.github.files.set(7203, [{ filename: "src/b.ts" }]);
    const gone = await opened(f, 7203);
    await f.settle();
    await wants(f, 9733);
    await wants(f, 9734, "src/b.ts");
    expect([await heldBy(f, 9733), await heldBy(f, 9734)]).toEqual([[7202], [7203]]);
    closed.state = "closed";
    f.github.pulls.splice(f.github.pulls.indexOf(gone), 1);
    await hourly(f);
    expect([fires(f, 9733).length, fires(f, 9734).length]).toEqual([1, 1]);
  });

  it("変更ファイルは頭ごとに 1 回だけ読み、触るファイルが替わったら待ちを判定し直す", async () => {
    const f = await Factory.create("live");
    const pull = await talk(f, 7204);
    await wants(f, 9735);
    await deliver(f, pull);
    await hourly(f);
    expect(filesReads(f, 7204)).toBe(1);
    expect(fires(f, 9735)).toHaveLength(0);
    f.github.files.set(7204, [{ filename: "src/b.ts" }]);
    await push(f, pull, { sha: SHA(72_040) });
    expect(filesReads(f, 7204)).toBe(2);
    expect(fires(f, 9735)).toHaveLength(1);
  });

  it("変更ファイルを読めなければ待たせず、同じ頭では読み直さない", async () => {
    const f = await Factory.create("live");
    f.github.filesStatus.set(7205, 500);
    await talk(f, 7205);
    await wants(f, 9736);
    expect(fires(f, 9736)).toHaveLength(1);
    f.github.filesStatus.clear();
    await hourly(f);
    expect(filesReads(f, 7205)).toBe(1);
  });

  it("rate limit で読めなかった変更ファイルは、後で読み直す", async () => {
    const f = await Factory.create("live");
    f.github.filesStatus.set(7206, 429);
    await talk(f, 7206);
    f.github.filesStatus.clear();
    await f.advance(60_000);
    await f.settle();
    await wants(f, 9737);
    expect(await heldBy(f, 9737)).toEqual([7206]);
  });

  it("人の名前の PR と、PLAN_OVERLAP_GATE が false の間の会話の PR は、読まず、待たせない", async () => {
    const f = await Factory.create("live");
    f.extraVars = { WIP_LIMIT_PER_OWNER: "3" };
    await talk(f, 7207, { author: "someone" });
    await wants(f, 9738);
    f.extraVars = { WIP_LIMIT_PER_OWNER: "3", PLAN_OVERLAP_GATE: "false" };
    await talk(f, 7208, { author: ROUTINE_PR_AUTHOR });
    await hourly(f);
    await wants(f, 9739);
    expect([fires(f, 9738).length, fires(f, 9739).length]).toEqual([1, 1]);
    expect([filesReads(f, 7207), filesReads(f, 7208)]).toEqual([0, 0]);
  });
});

describe("会話の PR を数える上限と、会話の側の動き", () => {
  it("今の頭を見てから 24 時間を過ぎたら、毎時の見直しで起動する", async () => {
    const f = await Factory.create("live");
    await talk(f, 7209);
    await wants(f, 9740);
    await f.advance(ATTENDED_HEAD_MS - HOUR);
    await hourly(f);
    expect(fires(f, 9740)).toHaveLength(0);
    await f.advance(HOUR);
    await hourly(f);
    expect(fires(f, 9740)).toHaveLength(1);
  });

  it("push があれば 24 時間は数え直すが（出来事を取りこぼしても）、72 時間は延びない", async () => {
    const f = await Factory.create("live");
    const pull = await talk(f, 7210);
    await wants(f, 9741);
    await f.advance(20 * HOUR);
    await push(f, pull, { sha: SHA(72_100) });
    await f.advance(20 * HOUR);
    pull.sha = SHA(72_101);
    await hourly(f);
    await f.advance(20 * HOUR);
    await hourly(f);
    expect(await heldBy(f, 9741), "60 時間。最後の頭からは 20 時間").toEqual([7210]);
    await push(f, pull, { sha: SHA(72_102) });
    await f.advance(ATTENDED_PULL_MS - 60 * HOUR);
    await hourly(f);
    expect(fires(f, 9741)).toHaveLength(1);
  });

  it("積んだ PR も数えるが、衝突の直しと Ready の対象にしない", async () => {
    const f = await Factory.create("live");
    const over = { base: "someone/lower", draft: true, mergeable: false, mergeableState: "dirty" };
    const pull = await talk(f, 7211, over);
    await wants(f, 9742);
    expect(await heldBy(f, 9742)).toEqual([7211]);
    await f.advance(HOUR);
    await hourly(f);
    expect(fires(f, 7211)).toHaveLength(0);
    expect(await f.planOf(7211)).toBeUndefined();
    expect(pull.draft).toBe(true);
  });

  it("push の直後に GitHub が衝突を計算中なら、台帳に載せて読み直し、毎時の見直しを待たずに衝突を直す", async () => {
    const f = await Factory.create("live");
    const pull = await talk(f, 7212, { mergeable: null, mergeableState: "unknown" });
    expect(filesReads(f, 7212)).toBe(1);
    expect(await f.planOf(7212)).toMatchObject({ phase: "human-driven" });
    Object.assign(pull, { mergeable: false, mergeableState: "dirty" });
    await f.advance(HOUR);
    await f.settle();
    expect(fires(f, 7212)).toHaveLength(1);
    await wants(f, 9743);
    expect(await heldBy(f, 9743), "直しの行ができても、重ねて数えない").toEqual([7212]);
  });
});

describe("会話の PR を数える期限が来たら、毎時の見直しを待たずに判定し直す", () => {
  const MINUTE = 60_000;

  /** 会話の PR 7231 だけに止められた待ち 9781 */
  async function blocked(): Promise<{ f: Factory; pull: FakePull }> {
    const f = await Factory.create("live");
    f.extraVars = { WIP_LIMIT_PER_OWNER: "3" };
    const pull = await talk(f, 7231);
    await wants(f, 9781);
    expect(await heldBy(f, 9781)).toEqual([7231]);
    return { f, pull };
  }

  async function until(f: Factory, ms: number): Promise<void> {
    await f.advance(ms);
    await f.settle();
  }

  it("期限の時刻の後に起動し、アラームは繰り返し鳴らない", async () => {
    const { f } = await blocked();
    await until(f, ATTENDED_HEAD_MS - HOUR);
    expect(fires(f, 9781)).toHaveLength(0);
    const reads = filesReads(f, 7231);
    await until(f, HOUR + MINUTE);
    expect(fires(f, 9781)).toHaveLength(1);
    expect(await heldBy(f, 9781)).toBeNull();
    expect(filesReads(f, 7231)).toBe(reads);
    expect(await f.advance(10 * MINUTE)).toBeLessThan(3);
  });

  it("期限の前の push で延びた期限で判定し、72 時間の上限で起動する", async () => {
    const { f, pull } = await blocked();
    for (const n of [1, 2, 3]) {
      await until(f, 20 * HOUR);
      await push(f, pull, { sha: SHA(72_310 + n) });
    }
    await until(f, ATTENDED_PULL_MS - 60 * HOUR - HOUR);
    expect(fires(f, 9781), "71 時間。最後の頭からは 11 時間").toHaveLength(0);
    await until(f, HOUR + MINUTE);
    expect(fires(f, 9781)).toHaveLength(1);
  });

  it("ほかの相手とも重なっていれば起動せず、その相手の期限で起動する", async () => {
    const f = await Factory.create("live");
    f.extraVars = { WIP_LIMIT_PER_OWNER: "3" };
    await talk(f, 7232);
    await f.advance(10 * HOUR);
    await talk(f, 7233, { ref: "someone/thread-y" });
    await wants(f, 9782);
    expect(await heldBy(f, 9782)).toEqual([7232, 7233]);
    await until(f, ATTENDED_HEAD_MS - 10 * HOUR + MINUTE);
    expect(fires(f, 9782)).toHaveLength(0);
    expect(await heldBy(f, 9782)).toEqual([7233]);
    await until(f, 10 * HOUR);
    expect(fires(f, 9782)).toHaveLength(1);
  });

  it("止めている待ちが無ければ、アラームを足さない", async () => {
    const f = await Factory.create("live");
    await talk(f, 7234);
    await until(f, MINUTE);
    expect(await f.alarmAt()).toBeNull();
  });

  it("アラームを失ってオーケストレーターが起き直しても、期限に起動する", async () => {
    const { f } = await blocked();
    await runInDurableObject(f.stub, (_i, state) => state.storage.deleteAlarm());
    await f.restart();
    expect(await f.alarmAt()).not.toBeNull();
    await until(f, ATTENDED_HEAD_MS + MINUTE);
    expect(fires(f, 9781)).toHaveLength(1);
  });

  it("関門を切にした後は、期限が過ぎてもアラームが繰り返し鳴らない", async () => {
    const { f } = await blocked();
    f.extraVars = { WIP_LIMIT_PER_OWNER: "3", PLAN_OVERLAP_GATE: "false" };
    expect(await f.advance(ATTENDED_HEAD_MS + HOUR)).toBeLessThan(5);
    expect(await f.advance(HOUR)).toBeLessThan(3);
  });
});

const DOC = "docs/design/director.md";
const changed = (...paths: string[]) => paths.map((filename) => ({ filename, status: "modified" }));

describe("設計の文書だけの重なりでは、実装の着手を待たせない", () => {
  it("相手の PR が開いていても、相手の実装の回が動いていても起動する", async () => {
    const f = await Factory.create("live");
    f.extraVars = { WIP_LIMIT_PER_OWNER: "3" };
    f.github.bodies.set(9751, estimate(DOC, "src/a.ts"));
    await implemented(f, 9751);
    await wants(f, 9752, DOC, "src/b.ts");
    expect(fires(f, 9752), "9751 の PR が開いている").toHaveLength(1);
    await wants(f, 9753, DOC, "src/c.ts");
    expect(fires(f, 9753), "9752 の実装の回も動いている").toHaveLength(1);
    expect([await heldBy(f, 9752), await heldBy(f, 9753)]).toEqual([null, null]);
  });

  it("ほかのファイルも重なれば待ち、overlapWith には軽くない重なりの相手だけが出る。軽い重なりだけが残ったら起動する", async () => {
    const f = await Factory.create("live");
    f.extraVars = { WIP_LIMIT_PER_OWNER: "4" };
    f.github.bodies.set(9754, estimate(DOC, "src/a.ts"));
    f.github.files.set(PR(9754), changed(DOC, "src/a.ts"));
    await implemented(f, 9754);
    f.github.bodies.set(9755, estimate(DOC, "src/b.ts"));
    await implemented(f, 9755);
    await wants(f, 9756, DOC, "src/a.ts");
    expect(fires(f, 9756)).toHaveLength(0);
    expect(await heldBy(f, 9756)).toEqual([9754]);

    f.github.files.set(PR(9754), changed(DOC));
    const pull = pullOf(f, 9754);
    if (pull) pull.sha = SHA(97_540);
    await poke(f, 9754);
    await f.settle();
    expect(fires(f, 9756)).toHaveLength(1);
    expect(await heldBy(f, 9756)).toBeNull();
  });

  it("会話の PR との重なりでも同じ", async () => {
    const f = await Factory.create("live");
    f.extraVars = { WIP_LIMIT_PER_OWNER: "3" };
    f.github.files.set(7221, changed(DOC, "src/a.ts"));
    const pull = await opened(f, 7221);
    await f.settle();
    await wants(f, 9757, DOC, "src/z.ts");
    await wants(f, 9758, DOC, "src/a.ts");
    expect(fires(f, 9757)).toHaveLength(1);
    expect(fires(f, 9758)).toHaveLength(0);
    expect([await heldBy(f, 9757), await heldBy(f, 9758)]).toEqual([null, [7221]]);

    f.github.files.set(7221, changed(DOC));
    await push(f, pull, { sha: SHA(72_210) });
    expect(fires(f, 9758)).toHaveLength(1);
  });
});

/** 先に動いている Issue と、その PR が変えるファイル */
type Rival = { issue: number; files: string[] };

/** 相手の PR が、レビュー待ちで開いている */
async function rival(f: Factory, { issue, files }: Rival): Promise<void> {
  f.github.bodies.set(issue, estimate(...files));
  f.github.files.set(PR(issue), changed(...files));
  await implemented(f, issue);
}

/** 頭の commit の検査とレビューが通り、Approve 待ちに入る */
async function pass(f: Factory, { issue }: Pick<Rival, "issue">): Promise<void> {
  checks(f, SHA(issue), "success");
  await poke(f, issue);
  await f.settle();
  expect(await f.planOf(issue)).toMatchObject({ phase: "approve-wait" });
}

describe("「レビューする対象」が「不可逆のみ」なら、Approve 待ちの相手を待たない", () => {
  const vars = (over: Record<string, string> = {}) => ({
    WIP_LIMIT_PER_OWNER: "4",
    MERGE_MODE: "irreversible",
    ...over,
  });

  it("相手が Approve 待ちなら起動し、overlapWith にも出ない。変更ファイルは頭ごとに 1 回しか読まない", async () => {
    const f = await Factory.create("live");
    f.extraVars = vars();
    f.github.bodies.set(9761, estimate("src/a.ts"));
    f.github.files.set(PR(9761), changed("src/a.ts"));
    await approvable(f, 9761);
    await wants(f, 9762);
    expect(fires(f, 9762)).toHaveLength(1);
    expect(await heldBy(f, 9762)).toBeNull();
    expect(filesReads(f, PR(9761))).toBe(1);
  });

  it("レビューの途中の相手は待ち、Approve 待ちに入った見直しで起動する。直しに戻った相手は待つ", async () => {
    const f = await Factory.create("live");
    f.extraVars = vars();
    await rival(f, { issue: 9763, files: ["src/a.ts"] });
    await wants(f, 9764);
    expect(fires(f, 9764)).toHaveLength(0);
    expect(await heldBy(f, 9764)).toEqual([9763]);
    await pass(f, { issue: 9763 });
    expect(fires(f, 9764)).toHaveLength(1);
    expect(await heldBy(f, 9764)).toBeNull();

    checks(f, SHA(9763), "failure");
    await poke(f, 9763);
    await f.settle();
    expect(await f.planOf(9763)).toMatchObject({ turn: "ai" });
    await wants(f, 9765, "src/a.ts");
    expect(fires(f, 9765)).toHaveLength(0);
    expect(await heldBy(f, 9765)).toContain(9763);
  });

  it("相手が複数なら、Approve 待ちでない相手だけが overlapWith に出る", async () => {
    const f = await Factory.create("live");
    f.extraVars = vars();
    await rival(f, { issue: 9766, files: ["src/a.ts"] });
    await rival(f, { issue: 9767, files: ["src/b.ts"] });
    await wants(f, 9768, "src/a.ts", "src/b.ts");
    expect(await heldBy(f, 9768)).toEqual([9766, 9767]);
    await pass(f, { issue: 9766 });
    expect(fires(f, 9768)).toHaveLength(0);
    expect(await heldBy(f, 9768)).toEqual([9767]);
    await pass(f, { issue: 9767 });
    expect(fires(f, 9768)).toHaveLength(1);
  });

  it.each([
    ["番人のファイル", ".github/workflows/ci.yml", ".github/workflows/ci.yml"],
    ["migrations/ のフォルダ名の見積もり", "migrations/0031_a.sql", "migrations/"],
    ["PROTECTED_PATHS のフォルダ名の見積もり", "src/keep/a.ts", "src/"],
  ])("%s で重なれば、Approve 待ちの相手でも待つ", async (_, file, mine) => {
    const f = await Factory.create("live");
    f.extraVars = vars({ PROTECTED_PATHS: "src/keep/" });
    await rival(f, { issue: 9769, files: [file] });
    await pass(f, { issue: 9769 });
    await wants(f, 9770, mine);
    expect(fires(f, 9770)).toHaveLength(0);
    expect(await heldBy(f, 9770)).toEqual([9769]);
  });

  it("相手の変更ファイルを読めなければ、見積もりでは番人のファイルを見落とすので待つ", async () => {
    const f = await Factory.create("live");
    f.extraVars = vars();
    await rival(f, { issue: 9771, files: ["src/a.ts"] });
    f.github.filesStatus.set(PR(9771), 500);
    await pass(f, { issue: 9771 });
    await wants(f, 9772);
    expect(fires(f, 9772)).toHaveLength(0);
    expect(await heldBy(f, 9772)).toEqual([9771]);
  });

  it.each(["all", "behavior", "high-risk", "hitl", "hotl", "unknown", ""])(
    "ほかの値（%s）では、Approve 待ちの相手でも待つ",
    async (mode) => {
      const f = await Factory.create("live");
      f.extraVars = vars({ MERGE_MODE: mode });
      await rival(f, { issue: 9773, files: ["src/a.ts"] });
      await pass(f, { issue: 9773 });
      await wants(f, 9774);
      expect(fires(f, 9774)).toHaveLength(0);
      expect(await heldBy(f, 9774)).toEqual([9773]);
    },
  );

  it("段を戻すと、枠を待っていた実装は、見直しで Approve 待ちの相手を待つ形に戻る", async () => {
    const f = await Factory.create("live");
    f.extraVars = vars({ WIP_LIMIT_PER_OWNER: "1" });
    await rival(f, { issue: 9775, files: ["src/a.ts"] });
    await pass(f, { issue: 9775 });
    await wants(f, 9776, "src/z.ts");
    expect(fires(f, 9776), "枠を使う").toHaveLength(1);
    await wants(f, 9777);
    expect(await f.planOf(9777)).toMatchObject({ turn: "waiting", overlapWith: null });

    f.extraVars = vars({ MERGE_MODE: "high-risk" });
    await sweepOver(f, 9777);
    expect(fires(f, 9777)).toHaveLength(0);
    expect(await heldBy(f, 9777)).toEqual([9775]);
  });
});

const AWAY = "dev-away";
const HERE = "dev-here";
const afkVars = (over: Record<string, string> = {}) => ({
  WIP_LIMIT_PER_OWNER: "4",
  MERGE_MODE: "high-risk",
  ...over,
});

/** 担当者の入った Issue に、実装の合図を付ける */
async function wantsFor(f: Factory, issue: number, logins: string[], ...paths: string[]) {
  f.github.issueAssignees.set(issue, logins);
  await wants(f, issue, ...paths);
}

/** 待ちと同じファイルを触る相手の PR が、Approve 待ちで開いている */
async function settledRival(f: Factory, on: Pick<Rival, "issue"> & Partial<Rival>): Promise<void> {
  await rival(f, { files: ["src/a.ts"], ...on });
  await pass(f, on);
}

const started = (f: Factory, ...issues: number[]) => issues.map((i) => fires(f, i).length);

describe("待つ側の人が AFK なら、Approve 待ちの相手を待たない", () => {
  it.each(["all", "behavior", "high-risk", "irreversible", ""])(
    "どの「レビューする対象」（%s）でも、AFK の人の Issue は起動する。変更ファイルは頭ごとに 1 回しか読まない",
    async (mode) => {
      const f = await Factory.create("live");
      f.extraVars = afkVars({ MERGE_MODE: mode });
      await leave(AWAY, f.now);
      await settledRival(f, { issue: 9801 });
      await wantsFor(f, 9802, [AWAY]);
      expect(started(f, 9802)).toEqual([1]);
      expect(await heldBy(f, 9802)).toBeNull();
      expect(filesReads(f, PR(9801))).toBe(1);
    },
  );

  it("ほかの人の Issue・1 人だけが AFK の Issue・担当者のいない Issue は待つ", async () => {
    const f = await Factory.create("live");
    f.extraVars = afkVars();
    await leave(AWAY, f.now);
    await settledRival(f, { issue: 9803 });
    await wantsFor(f, 9804, [HERE]);
    await wantsFor(f, 9805, [AWAY, HERE]);
    await wantsFor(f, 9806, []);
    expect(started(f, 9804, 9805, 9806)).toEqual([0, 0, 0]);
    expect([await heldBy(f, 9804), await heldBy(f, 9805)]).toEqual([[9803], [9803]]);
  });

  it("レビュー中の相手は待ち、Approve 待ちに入ると AFK の人の待ちだけが起動する。直しに戻った相手は待つ", async () => {
    const f = await Factory.create("live");
    f.extraVars = afkVars();
    await leave(AWAY, f.now);
    await rival(f, { issue: 9807, files: ["src/a.ts", "src/b.ts"] });
    await wantsFor(f, 9808, [AWAY]);
    await wantsFor(f, 9809, [HERE]);
    expect([await heldBy(f, 9808), await heldBy(f, 9809)]).toEqual([[9807], [9807]]);
    await pass(f, { issue: 9807 });
    expect(started(f, 9808, 9809)).toEqual([1, 0]);
    expect(await heldBy(f, 9809)).toContain(9807);

    checks(f, SHA(9807), "failure");
    await poke(f, 9807);
    await f.settle();
    expect(await f.planOf(9807)).toMatchObject({ turn: "ai" });
    await wantsFor(f, 9810, [AWAY], "src/b.ts");
    expect(started(f, 9810)).toEqual([0]);
    expect(await heldBy(f, 9810)).toEqual([9807]);
  });

  it.each([
    ["番人のファイル", ".mergify.yml", "src/keep/"],
    ["migrations/", "migrations/0031_a.sql", "src/keep/"],
    ["PROTECTED_PATHS", "src/keep/a.ts", "src/keep/"],
    ["読めない項目のある PROTECTED_PATHS", "src/a.ts", "src/keep/,/docs"],
  ])("%s で重なれば、AFK でも待つ", async (_, file, PROTECTED_PATHS) => {
    const f = await Factory.create("live");
    f.extraVars = afkVars({ PROTECTED_PATHS });
    await leave(AWAY, f.now);
    await settledRival(f, { issue: 9811, files: [file] });
    await wantsFor(f, 9812, [AWAY], file);
    expect(started(f, 9812)).toEqual([0]);
    expect(await heldBy(f, 9812)).toEqual([9811]);
  });

  it("相手の変更ファイルを読めなければ、AFK でも待つ", async () => {
    const f = await Factory.create("live");
    f.extraVars = afkVars();
    await leave(AWAY, f.now);
    f.github.filesStatus.set(PR(9813), 500);
    await settledRival(f, { issue: 9813 });
    await wantsFor(f, 9814, [AWAY]);
    expect(started(f, 9814)).toEqual([0]);
    expect(await heldBy(f, 9814)).toEqual([9813]);
  });

  it("終わりの予定を過ぎると、次の着手から待つ。もう始めた実装は止めない", async () => {
    const f = await Factory.create("live");
    f.extraVars = afkVars();
    await leave(AWAY, f.now, f.now + 600_000);
    await settledRival(f, { issue: 9815 });
    await wantsFor(f, 9816, [AWAY]);
    await f.claim(9816, 1);
    await f.advance(600_000);
    await wantsFor(f, 9817, [AWAY]);
    expect(started(f, 9816, 9817)).toEqual([1, 0]);
    expect(await f.planOf(9816)).toMatchObject({ turn: "ai", phase: "implementing" });
    expect(await heldBy(f, 9817)).toContain(9815);
  });
});

describe("待つ側の人が AFK なら、変更ファイルを全部読めた会話の PR を待たない", () => {
  const many = changed("src/a.ts", ...Array.from({ length: 99 }, (_, i) => `src/many/${i}.ts`));

  async function awayScene(over: Record<string, string> = {}): Promise<Factory> {
    const f = await Factory.create("live");
    f.extraVars = afkVars(over);
    await leave(AWAY, f.now);
    return f;
  }

  it.each(["high-risk", "irreversible"])(
    "AFK の人の Issue だけが起動し、ほかの人の Issue は待つ（%s）。変更ファイルは 1 回しか読まない",
    async (mode) => {
      const f = await awayScene({ MERGE_MODE: mode });
      f.github.files.set(7251, changed("src/a.ts", "src/b.ts"));
      await opened(f, 7251);
      await f.settle();
      await wantsFor(f, 9831, [AWAY]);
      await wantsFor(f, 9832, [HERE], "src/b.ts");
      expect(started(f, 9831, 9832)).toEqual([1, 0]);
      expect([await heldBy(f, 9831), await heldBy(f, 9832)]).toEqual([null, [7251]]);
      expect(filesReads(f, 7251)).toBe(1);
    },
  );

  it("PROTECTED_PATHS のファイルで重なれば、AFK でも待つ", async () => {
    const f = await awayScene({ PROTECTED_PATHS: "src/a.ts" });
    await talk(f, 7253);
    await wantsFor(f, 9834, [AWAY]);
    expect(await heldBy(f, 9834)).toEqual([7253]);
  });

  it("読めていた会話の PR が次の頭で読めなくなると、ほかの人の待ちだけが解ける。読み直さない", async () => {
    const f = await awayScene({ PROTECTED_PATHS: "src/a.ts" });
    f.github.files.set(7254, changed("src/a.ts", "src/b.ts"));
    const pull = await opened(f, 7254);
    await f.settle();
    await wantsFor(f, 9835, [HERE], "src/b.ts");
    await wantsFor(f, 9836, [AWAY]);
    expect([await heldBy(f, 9835), await heldBy(f, 9836)]).toEqual([[7254], [7254]]);
    f.github.filesStatus.set(7254, 500);
    await push(f, pull, { sha: SHA(72_540) });
    await hourly(f);
    expect(started(f, 9835, 9836)).toEqual([1, 0]);
    expect(await heldBy(f, 9836)).toEqual([7254]);
    expect(filesReads(f, 7254)).toBe(2);
  });

  it.each<[string, (f: Factory, pull: FakePull) => Promise<unknown>]>([
    [
      "閉じる",
      async (f, pull) => {
        pull.state = "closed";
        await deliver(f, pull, "closed");
        await f.settle();
      },
    ],
    [
      "閉じた出来事を取りこぼして毎時の見直しで気付く",
      async (f, pull) => {
        pull.state = "closed";
        await hourly(f);
      },
    ],
    [
      "次の頭で読めて重ならなくなる",
      async (f, pull) => {
        f.github.files.set(pull.number, changed("src/b.ts"));
        await push(f, pull, { sha: SHA(72_562) });
      },
    ],
    ["次の頭で全部読める", (f, pull) => push(f, pull, { sha: SHA(72_563) })],
    [
      "数える期限が過ぎる",
      async (f) => {
        await f.advance(ATTENDED_HEAD_MS + 60_000);
        await f.settle();
      },
    ],
  ])("読めなかった会話の PR が、%sと、AFK の人の待ちも解ける", async (_, free) => {
    const f = await awayScene();
    const pull = await talk(f, 7256);
    f.github.filesStatus.set(7256, 500);
    await push(f, pull, { sha: SHA(72_560) });
    f.github.filesStatus.clear();
    await wantsFor(f, 9837, [AWAY]);
    expect(await heldBy(f, 9837)).toEqual([7256]);
    await free(f, pull);
    expect(started(f, 9837)).toEqual([1]);
    expect(await heldBy(f, 9837)).toBeNull();
  });

  it("一度も読めていない会話の PR では、AFK の人の Issue も待たない", async () => {
    const f = await awayScene();
    f.github.filesStatus.set(7257, 500);
    await talk(f, 7257);
    await wantsFor(f, 9838, [AWAY]);
    expect(started(f, 9838)).toEqual([1]);
  });

  it.each([
    ["列を足す前に読んだ行", "NULL"],
    ["列を知らない版が、次の頭を読んだ行", "'older-head'"],
  ])(
    "全部読めたかが分からない行（%s）は AFK の人の Issue を待たせ、次の頭で一覧が同じまま全部読めると解ける",
    async (_, full) => {
      const f = await awayScene();
      const pull = await talk(f, 7258);
      await runInDurableObject(f.stub, (_d, { storage }) => {
        storage.sql.exec(`UPDATE pulls SET touch_full_sha = ${full} WHERE pr = 7258`);
      });
      await wantsFor(f, 9839, [AWAY]);
      expect(started(f, 9839)).toEqual([0]);
      expect(await heldBy(f, 9839)).toEqual([7258]);
      await push(f, pull, { sha: SHA(72_580) });
      expect(started(f, 9839)).toEqual([1]);
    },
  );

  it("枠を待つ間に会話の PR の変更ファイルが 100 件に届いたら、AFK の人の待ちは、枠が空いても待つ", async () => {
    const f = await awayScene({ WIP_LIMIT_PER_OWNER: "1" });
    const pull = await talk(f, 7259);
    await wantsFor(f, 9840, [AWAY], "src/z.ts");
    await wantsFor(f, 9841, [AWAY]);
    expect(await f.planOf(9841)).toMatchObject({ turn: "waiting", overlapWith: null });
    f.github.files.set(7259, many);
    await push(f, pull, { sha: SHA(72_590) });
    f.extraVars = afkVars({ WIP_LIMIT_PER_OWNER: "2" });
    await poke(f, 9840);
    await f.settle();
    expect(started(f, 9840, 9841)).toEqual([1, 0]);
    expect(await heldBy(f, 9841)).toEqual([7259]);
  });
});

describe("AFK の人の待ちを、アラームの外で判定し直すとき", () => {
  /** AFK の人の枠が埋まり、Approve 待ちの相手（rivalIssue）と重なる 9822 が枠を待っている */
  async function queued(rivalIssue: number): Promise<Factory> {
    const f = await Factory.create("live");
    f.extraVars = afkVars({ WIP_LIMIT_PER_OWNER: "1" });
    await leave(AWAY, f.now);
    await settledRival(f, { issue: rivalIssue });
    await wantsFor(f, 9821, [AWAY], "src/z.ts");
    await wantsFor(f, 9822, [AWAY]);
    expect(started(f, 9821, 9822)).toEqual([1, 0]);
    expect(await f.planOf(9822)).toMatchObject({ turn: "waiting", overlapWith: null });
    return f;
  }

  it("枠を待つ AFK の人の待ちは、起き直した直後に会話の PR が閉じても、止めたものにしない", async () => {
    const f = await queued(9823);
    const pull = await opened(f, 7241);
    f.github.files.set(7241, changed("src/c.ts"));
    await push(f, pull, { sha: SHA(72_410) });
    await wantsFor(f, 9824, [HERE], "src/c.ts");
    expect(await heldBy(f, 9824)).toEqual([7241]);

    await f.restart();
    pull.state = "closed";
    await deliver(f, pull, "closed");
    expect(await heldBy(f, 9822)).toBeNull();
    await f.settle();
    expect(started(f, 9822, 9824)).toEqual([0, 1]);
    expect(await heldBy(f, 9822)).toBeNull();
  });

  const remake = { pr: 990, branch: "someone/work", base: "main", sha: "h990", issues: [9899] };
  it.each<[string, (f: Factory) => Promise<unknown>]>([
    ["枠の上限が増えた後の出来事", (f) => poke(f, 9821)],
    [
      "アカウントの再開",
      (f) =>
        runInDurableObject(f.stub, (d: Director, { storage }) => {
          const until = f.now + HOUR;
          storage.sql.exec("INSERT INTO account_rests VALUES ('someone', 'a1', ?, 0)", until);
          return d.resumeAccount("someone", "a1");
        }),
    ],
    ["PR の作り直し", (f) => runInDurableObject(f.stub, (d: Director) => d.beginRemake(remake))],
  ])("起き直した直後の%sでも、止めたものにせず起動する", async (_, enter) => {
    const f = await queued(9825);
    f.extraVars = afkVars({ WIP_LIMIT_PER_OWNER: "2" });
    await f.restart();
    await enter(f);
    expect(await heldBy(f, 9822)).toBeNull();
    await f.settle();
    expect(started(f, 9822)).toEqual([1]);
  });

  it("待ちを判定し直さない出来事では、AFK の状態を読まない", async () => {
    const f = await queued(9826);
    const load = vi.fn<() => Promise<void>>(() => Promise.resolve());
    await runInDurableObject(f.stub, (d: Director) => {
      (d as unknown as { afk: { load: () => Promise<void> } }).afk.load = load;
    });
    await poke(f, 9821);
    expect(load).not.toHaveBeenCalled();
  });
});
