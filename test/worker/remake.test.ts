/** 人の名義の PR を作り直す途中の行（src/director/remake-store.ts）。行を書く受け手はまだ無いので、オーケストレーターの口を直に呼ぶ */
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { JudgedPull, RemakeMove, RemakeSource } from "../../src/director/contract.ts";
import type { Director } from "../../src/director/director.ts";
import { AI_DEADLINE_MS, MAX_FIRE_WAIT_MS } from "../../src/flow/core/rules.ts";
import { Factory, PLAN_COALESCE_MS } from "./support/factory.ts";
import { HOUR, pullRequest } from "./support/inputs.ts";
import {
  fires,
  GO,
  implemented,
  label,
  pullOf,
  put,
  SHA,
  start,
  sweepOver,
} from "./support/plan-flow.ts";
import { clearRecords, rows } from "./support/records.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

const ISSUE = 22621;
const OTHER = 22622;
const SOURCE = 900;
const MADE = 901;

const source = (...issues: number[]) => ({
  pr: SOURCE,
  branch: "someone/work",
  base: "main",
  sha: "h900",
  issues,
});

/** オーケストレーターの口。行を書く口は、Worker の側にまだ呼ぶ所が無い */
const director = (f: Factory) => {
  const on = <T>(call: (d: Director) => Promise<T>) => runInDurableObject(f.stub, call);
  return {
    beginRemake: (given: RemakeSource) => on((d: Director) => d.beginRemake(given)),
    moveRemake: (pr: number, to: RemakeMove) => on((d: Director) => d.moveRemake(pr, to)),
    remakeHolding: (pull: JudgedPull) => on((d: Director) => d.remakeHolding(pull)),
    remakesUnderway: () => on((d: Director) => d.remakesUnderway()),
  };
};

const reviews = () => rows("SELECT issue, cause FROM plan_shadow ORDER BY issue");

describe("作り直しの行", () => {
  it("同じ元の PR では 2 行めを作らず、進めない段階には進めない", async () => {
    const f = await Factory.create("live");
    const first = await director(f).beginRemake(source(ISSUE, ISSUE));
    expect(first).toMatchObject({ stage: "closing", newPr: null, issues: [ISSUE] });
    expect(await director(f).beginRemake(source(OTHER))).toEqual(first);
    expect(await director(f).remakesUnderway()).toEqual([first]);
    expect(await director(f).moveRemake(SOURCE, { stage: "made" }), "進めない段階").toBeNull();
    expect(await director(f).moveRemake(MADE, { stage: "reopening" }), "行が無い").toBeNull();
    await director(f).moveRemake(SOURCE, { stage: "copying", newPr: MADE });
    expect(await director(f).moveRemake(SOURCE, { stage: "made" })).toMatchObject({ rev: 3 });
    expect(await director(f).remakesUnderway()).toEqual([]);
    expect(await director(f).beginRemake(source(ISSUE)), "終えた後も作らない").toMatchObject({
      stage: "made",
      newPr: MADE,
    });
  });

  it("更新の番号は、元の PR が違っても 1 つの通しで進む", async () => {
    const f = await Factory.create("live");
    await director(f).beginRemake(source(ISSUE));
    const second = await director(f).beginRemake({ ...source(OTHER), pr: SOURCE + 10 });
    expect(second.rev).toBe(2);
    expect(await director(f).moveRemake(SOURCE, { stage: "reopening" })).toMatchObject({ rev: 3 });
  });
});

describe("作り直しを終えたとき", () => {
  it("指す Issue を、どれもすぐ見直す。段階を進めただけでは見直さない", async () => {
    const f = await Factory.create("live");
    await director(f).beginRemake(source(ISSUE, OTHER));
    await director(f).moveRemake(SOURCE, { stage: "reopening" });
    await f.settle();
    expect(await reviews()).toEqual([]);
    await director(f).moveRemake(SOURCE, { stage: "reopened" });
    await f.settle();
    expect(await reviews()).toEqual([
      { issue: ISSUE, cause: "remade" },
      { issue: OTHER, cause: "remade" },
    ]);
  });
});

/** 作り直しを、元を閉じて新しい PR を作ったところまで進めて終える */
async function remade(f: Factory): Promise<void> {
  await director(f).moveRemake(SOURCE, { stage: "copying", newPr: MADE });
  await director(f).moveRemake(SOURCE, { stage: "made" });
}

/** 作り直した PR。本文の閉じる言葉で Issue を指す */
const madePull = {
  number: MADE,
  ref: "someone/work",
  sha: "h901",
  state: "open" as const,
  draft: false,
  mergedAt: null,
  author: "someone",
  body: `Closes #${ISSUE}`,
};

describe("承認を止める行を答える口", () => {
  const LATER = 902;
  const onBranch = (pr: number): JudgedPull => ({
    pr,
    branch: "someone/work",
    sha: "h902",
    sharing: [],
  });

  it("新しい PR が閉じるまでは同じブランチの PR も、閉じた後は元と新しい PR だけを止める", async () => {
    const f = await Factory.create("live");
    const held = () =>
      Promise.all([SOURCE, MADE, LATER].map((pr) => director(f).remakeHolding(onBranch(pr))));
    expect(await held(), "行が無い").toEqual([null, null, null]);
    await director(f).beginRemake(source(ISSUE));
    expect(await held(), "途中").toEqual([SOURCE, SOURCE, SOURCE]);
    await remade(f);
    expect(await held(), "新しい PR をまだ知らない").toEqual([SOURCE, SOURCE, SOURCE]);
    await f.webhook(pullRequest(ISSUE, MADE, f.now, "opened"));
    expect(await held(), "開いている").toEqual([SOURCE, SOURCE, SOURCE]);
    await f.advance(HOUR);
    await f.webhook(pullRequest(ISSUE, MADE, f.now, "closed"));
    expect(await held(), "閉じた").toEqual([SOURCE, SOURCE, null]);
  });
});

/** 次に GitHub を読んだとき、その読みの間に 1 回だけ act をする（オーケストレーターの中で動くので、口は直に呼ぶ） */
async function whileReading(f: Factory, act: (d: Director) => Promise<unknown>): Promise<void> {
  await runInDurableObject(f.stub, (d: Director) => {
    const target = d as unknown as { githubFetch: typeof fetch };
    target.githubFetch = async (input, init) => {
      target.githubFetch = f.github.fetch;
      const answer = await f.github.fetch(input, init);
      await act(d);
      return answer;
    };
  });
}

describe("作り直しの途中の Issue", () => {
  it("指すどの Issue も、合図や毎時の突き合わせで見直しても起動せず、終えたら起動する", async () => {
    const f = await Factory.create("live");
    await director(f).beginRemake(source(ISSUE, OTHER));
    for (const [issue, labels] of [
      [ISSUE, GO],
      [OTHER, ["next:refine"]],
    ] as const) {
      await label(f, issue, [...labels]);
    }
    await f.settle();
    await sweepOver(f, ISSUE, OTHER);
    await f.advance(HOUR);
    await f.cron();
    await f.settle();
    expect(f.fire.fired).toBe(0);
    expect(f.github.labelsOf(ISSUE), "ラベルも書かない").toEqual(GO);
    await director(f).moveRemake(SOURCE, { stage: "reopening" });
    await director(f).moveRemake(SOURCE, { stage: "left" });
    await f.settle();
    expect([fires(f, ISSUE).length, fires(f, OTHER).length]).toEqual([1, 1]);
  });

  it("閉じた PR の人待ちも、Ready の失敗の人待ちも立てない", async () => {
    const f = await Factory.create("live");
    await implemented(f, ISSUE);
    await director(f).beginRemake(source(ISSUE));
    const pull = pullOf(f, ISSUE);
    if (pull === undefined) throw new Error("PR が無い");
    pull.state = "closed";
    await f.stub.readyFailed({ issue: ISSUE, pr: pull.number, sha: SHA(ISSUE) } as never);
    await sweepOver(f, ISSUE);
    expect(await f.planOf(ISSUE)).toMatchObject({ phase: "review-wait", wait: null });
    expect(f.github.labelsOf(ISSUE)).not.toContain("state:needs-help");
    await remade(f);
    await f.settle();
    expect(await f.planOf(ISSUE), "終えた後は、今までどおり").toMatchObject({ wait: "pr-closed" });
  });

  it("取られて動いている回は止めない", async () => {
    const f = await Factory.create("live");
    const token = await start(f, ISSUE);
    await director(f).beginRemake(source(ISSUE));
    expect(await f.planOf(ISSUE)).toMatchObject({ turn: "ai", run: 1 });
    expect(await f.done(ISSUE, 1, "blocked", token)).toBe(200);
  });
});

describe("行を書く前に頼んだ、まだ取られていない回", () => {
  const ends = () => rows("SELECT run, end_kind FROM runs ORDER BY run");

  /** 期限を全部過ぎても何も起きず、終えて新しい PR が Issue を指していれば、別の実装を始めない */
  async function staysQuiet(f: Factory, already: number): Promise<void> {
    await f.advance(MAX_FIRE_WAIT_MS + HOUR);
    await f.cron();
    await f.settle();
    expect(fires(f, ISSUE).length).toBe(already);
    expect(await f.planOf(ISSUE)).toMatchObject({ wait: null, run: null });
    expect(await ends()).toEqual([{ run: 1, end_kind: "superseded" }]);
    f.github.pulls.push(madePull);
    await remade(f);
    await f.settle();
    expect(fires(f, ISSUE).length).toBe(already);
    expect(await f.planOf(ISSUE)).toMatchObject({ wait: null, job: null, linkedHold: MADE });
  }

  it("積まれた起動は /fire を呼ばない", async () => {
    const f = await Factory.create("live");
    await label(f, ISSUE, GO);
    await f.advance(PLAN_COALESCE_MS);
    expect(f.fireQueue.length, "積まれている").toBe(1);
    await director(f).beginRemake(source(ISSUE));
    await f.settle();
    await staysQuiet(f, 0);
  });

  it("起動済みの回は取れない", async () => {
    const f = await Factory.create("live");
    await label(f, ISSUE, GO);
    await f.settle();
    expect(fires(f, ISSUE).length).toBe(1);
    await director(f).beginRemake(source(ISSUE));
    expect(await f.claim(ISSUE, 1, "late")).toMatchObject({ claimed: false });
    await staysQuiet(f, 1);
  });

  it("元の PR を開き直して終えたら、新しい番号の回で選び直す", async () => {
    const f = await Factory.create("live");
    await put(f, [ISSUE, OTHER], GO);
    await director(f).beginRemake(source(ISSUE, OTHER));
    await director(f).moveRemake(SOURCE, { stage: "reopening" });
    await director(f).moveRemake(SOURCE, { stage: "left" });
    await f.settle();
    for (const issue of [ISSUE, OTHER]) {
      expect(fires(f, issue).length, "2 つとも引き上げ、どちらも起動し直す").toBe(2);
      expect(await f.claim(issue, 2, `again-${issue}`)).toMatchObject({ claimed: true });
    }
  });
});

describe("見直しが GitHub を読む間に、作り直しが動いたとき", () => {
  const judged = () => rows("SELECT outcome, phase FROM plan_shadow ORDER BY at");

  it("始まったら、読んだ姿では起動しない", async () => {
    const f = await Factory.create("live");
    await label(f, ISSUE, GO);
    await whileReading(f, (d) => d.beginRemake(source(ISSUE)));
    await f.settle();
    expect(f.fire.fired).toBe(0);
    expect(await judged()).toEqual([{ outcome: "ok", phase: null }]);
  });

  it("始まって終わったら、読んだ姿では起動せず、新しい PR を読み直して決める", async () => {
    const f = await Factory.create("live");
    await label(f, ISSUE, GO);
    await whileReading(f, async (d) => {
      await d.beginRemake(source(ISSUE));
      f.github.pulls.push(madePull);
      await d.moveRemake(SOURCE, { stage: "copying", newPr: MADE });
      await d.moveRemake(SOURCE, { stage: "made" });
    });
    await f.settle();
    expect(f.fire.fired).toBe(0);
    expect((await judged())[0]).toEqual({ outcome: "ok", phase: null });
    expect(await f.planOf(ISSUE)).toMatchObject({ job: null, linkedHold: MADE });
  });
});

describe("枠の取り合い", () => {
  const LAST = 22623;
  const turns = () =>
    rows("SELECT from_turn, to_turn, reason FROM turn_transitions WHERE reason = 'plan:remake'");

  async function oneSlot(): Promise<Factory> {
    const f = await Factory.create("live");
    f.extraVars = { WIP_LIMIT_PER_OWNER: "1" };
    return f;
  }

  it("引き上げた回の枠には、後ろの待ちが入る", async () => {
    const f = await oneSlot();
    await put(f, [ISSUE, LAST], GO);
    expect([fires(f, ISSUE).length, fires(f, LAST).length]).toEqual([1, 0]);
    await director(f).beginRemake(source(ISSUE));
    await f.settle();
    expect(fires(f, LAST).length).toBe(1);
    expect(await turns()).toEqual([{ from_turn: "ai", to_turn: "waiting", reason: "plan:remake" }]);
  });

  it("引き上げた実装と触るファイルの重なっていた待ちも始まる", async () => {
    const f = await Factory.create("live");
    f.extraVars = { WIP_LIMIT_PER_OWNER: "2" };
    const body = "## 触るファイルの見積もり\n\n- `src/a.ts`（直す）\n";
    for (const issue of [ISSUE, LAST]) f.github.bodies.set(issue, body);
    await put(f, [ISSUE, LAST], GO);
    expect(await f.planOf(LAST), "重なりで待つ").toMatchObject({ overlapWith: [ISSUE] });
    await director(f).beginRemake(source(ISSUE));
    await f.settle();
    expect(fires(f, LAST).length).toBe(1);
  });

  it("途中に終わった回の枠には、後ろの待ちが入る", async () => {
    const f = await oneSlot();
    const token = await start(f, ISSUE);
    await put(f, [LAST], GO);
    await director(f).beginRemake(source(ISSUE));
    await f.settle();
    expect(fires(f, LAST).length, "動いている間は空けない").toBe(0);
    await f.done(ISSUE, 1, "blocked", token);
    await f.settle();
    expect(fires(f, LAST).length).toBe(1);
    await remade(f);
    await f.settle();
    expect(await f.planOf(ISSUE), "終わり方は残る").toMatchObject({ wait: "answer" });
  });

  it("途中に期限を過ぎた回の枠には後ろの待ちが入り、終えた後の出し直しは枠を待つ", async () => {
    const f = await oneSlot();
    await start(f, ISSUE);
    await put(f, [LAST], GO);
    await director(f).beginRemake(source(ISSUE));
    await sweepOver(f, ISSUE);
    await f.advance(AI_DEADLINE_MS);
    await f.settle();
    expect(fires(f, LAST).length, "毎時の突き合わせを待たない").toBe(1);
    expect(await f.claim(LAST, 1, "last")).toMatchObject({ claimed: true });
    await director(f).moveRemake(SOURCE, { stage: "reopening" });
    await director(f).moveRemake(SOURCE, { stage: "left" });
    await f.settle();
    expect(fires(f, ISSUE).length).toBe(1);
    expect(await f.planOf(ISSUE)).toMatchObject({ turn: "waiting", job: "implement" });
  });

  it("途中の Issue の待ちは、空いた枠をふさがない", async () => {
    const f = await Factory.create("live");
    f.extraVars = { WIP_LIMIT_PER_OWNER: "1" };
    const token = await start(f, 22620);
    await put(f, [ISSUE, LAST], GO);
    await director(f).beginRemake(source(ISSUE));
    await f.done(22620, 1, "blocked", token);
    await f.settle();
    expect([fires(f, ISSUE).length, fires(f, LAST).length]).toEqual([0, 1]);
  });

  it("空いた枠に入るはずの待ちが、見直す前か読む間に途中になったら、後ろの待ちを起動する", async () => {
    for (const reading of [false, true]) {
      const f = await Factory.create("live");
      f.extraVars = { WIP_LIMIT_PER_OWNER: "1" };
      const token = await start(f, 22620);
      await put(f, [ISSUE, LAST], GO);
      await f.done(22620, 1, "blocked", token);
      // 終わった回の見直しが枠を空け、先頭の待ちを起こすところまで進める
      await f.advance(PLAN_COALESCE_MS);
      await (reading
        ? whileReading(f, (d) => d.beginRemake(source(ISSUE)))
        : director(f).beginRemake(source(ISSUE)));
      await f.settle();
      expect([fires(f, ISSUE).length, fires(f, LAST).length], `読む間: ${reading}`).toEqual([0, 1]);
    }
  });
});
