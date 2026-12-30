/**
 * 枠が空いたときに見直す待ち（実装・直し）を、空きに入るものだけにする（Issue #1347）。値はすべて作り物
 */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { nextAutoPickDayAt } from "../../src/director/core/auto-pick.ts";
import { clearRecords, Factory, issueLabel, MIN } from "./support/factory.ts";
import { FakeFire } from "./support/fake-fire.ts";
import {
  approvable,
  checks,
  fires,
  GO,
  implemented,
  label,
  openPull,
  poke,
  pullOf,
  SHA,
} from "./support/plan-flow.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

const STOP = ["next:human"];

async function factory(vars: Record<string, string>): Promise<Factory> {
  const f = await Factory.create("live");
  f.extraVars = vars;
  return f;
}

/** 1 つずつ settle して、待ちに入る順を決める */
async function put(f: Factory, issues: readonly number[], labels: string[]): Promise<void> {
  for (const issue of issues) {
    await label(f, issue, labels);
    await f.settle();
  }
}

const range = (from: number, n: number) => Array.from({ length: n }, (_, i) => from + i);

const fired = (f: Factory, issues: readonly number[]) =>
  issues.filter((issue) => fires(f, issue).length > 0);

const reviews = async (issue: number) =>
  (
    await env.DB.prepare("SELECT COUNT(*) AS n FROM plan_shadow WHERE issue = ?")
      .bind(issue)
      .first<{ n: number }>()
  )?.n ?? 0;

const estimate = (path: string) =>
  `## 目的\n\n試し\n\n## 触るファイルの見積もり\n\n- \`${path}\`（直す）\n`;

const closePull = (f: Factory, issue: number) => {
  const pull = pullOf(f, issue)!;
  pull.state = "closed";
  pull.mergedAt = new Date().toISOString();
};

describe("枠が 1 つ空いてからの GitHub の読みの回数", () => {
  /** 枠 10 が全部埋まり、実装の待ちが waiters 件あるところから、1 つ空けて落ち着くまで */
  async function readsAfterFree(waiters: number) {
    const f = await factory({ WIP_LIMIT_PER_OWNER: "10" });
    const [running, waiting] = [range(5001, 10), range(5101, waiters)];
    await put(f, [...running, ...waiting], GO);
    expect(fired(f, [...running, ...waiting])).toEqual(running);
    const before = f.github.calls.length;
    await put(f, [running[0]!], STOP);
    expect(fired(f, waiting), "先頭だけが起動する").toEqual([waiting[0]]);
    return f.github.calls.length - before;
  }

  it("待ちが 20 件でも 5 件でも同じで、待ちを全部見直していたときより少ない", async () => {
    const five = await readsAfterFree(5);
    const twenty = await readsAfterFree(20);
    expect(twenty).toBe(five);
    // 待ちを全部見直していたときは、同じ場面で 5 件なら 17 回・20 件なら 62 回だった
    expect(five).toBeLessThan(17);
  });
});

describe("先頭の待ちが始められないとき、後ろの始められる待ちが空いた枠に入る", () => {
  it("人が先頭の合図を外した（知らせは届いていない）", async () => {
    const f = await factory({ WIP_LIMIT_PER_OWNER: "1" });
    await put(f, [5201, 5202, 5203, 5204], GO);
    const behind = await reviews(5204);
    f.github.labels.set(5202, new Set(STOP));
    await put(f, [5201], STOP);
    expect(fired(f, [5202, 5203, 5204])).toEqual([5203]);
    expect(await reviews(5204), "空きに入らない待ちは見直さない").toBe(behind);
  });

  it("先頭が、起こされた見直しで初めて、触るファイルが重なると分かった", async () => {
    const f = await factory({ WIP_LIMIT_PER_OWNER: "2" });
    f.github.bodies.set(5211, estimate("src/a.ts"));
    await implemented(f, 5211);
    await put(f, [5212, 5213, 5214], GO);
    expect(fired(f, [5212, 5213, 5214])).toEqual([5212]);
    // 待ちに入った後で、本文に見積もりが足された（知らせは届いていない）
    f.github.bodies.set(5213, estimate("src/a.ts"));
    await put(f, [5212], STOP);
    expect(await f.planOf(5213)).toMatchObject({ turn: "waiting", overlapWith: [5211] });
    expect(fired(f, [5213, 5214])).toEqual([5214]);
  });

  it("先頭が重なりで止まっていると控えにあれば、見直さずに飛ばす", async () => {
    const f = await factory({ WIP_LIMIT_PER_OWNER: "2" });
    f.github.bodies.set(5221, estimate("src/a.ts"));
    await implemented(f, 5221);
    await put(f, [5222], GO);
    f.github.bodies.set(5223, estimate("src/a.ts"));
    await put(f, [5223, 5224], GO);
    const stopped = await reviews(5223);
    await put(f, [5222], STOP);
    expect(fired(f, [5223, 5224])).toEqual([5224]);
    expect(await reviews(5223)).toBe(stopped);
  });

  it("自動で拾う 1 日の上限に届いた待ちを飛ばして実装の待ちが入り、日が替われば続きを拾う", async () => {
    const f = await factory({
      PLAN_AUTO_REFINE: "true",
      PLAN_AUTO_PICK_PER_DAY: "1",
      WIP_LIMIT_TOTAL: "2",
      WIP_LIMIT_REFINE_SCOPE_PER_OWNER: "9",
    });
    const auto = ["priority:p2", "risk:minor", "effort:low"];
    await put(f, [5231], auto);
    await put(f, [5232], GO);
    // 5233 は枠が埋まってから待ちに入る
    await put(f, [5233], auto);
    await put(f, [5234], GO);
    expect(fired(f, [5231, 5232, 5233, 5234])).toEqual([5231, 5232]);
    await put(f, [5231], STOP);
    expect(fired(f, [5233, 5234])).toEqual([5234]);
    await put(f, [5232], STOP);
    expect(fired(f, [5233]), "枠は空いたが、上限に届いている").toEqual([]);

    await f.advanceTo(nextAutoPickDayAt(f.now) + MIN);
    await f.settle();
    expect(fired(f, [5233])).toEqual([5233]);
  });

  describe("起動の口の残り", () => {
    const URL_A = "https://fire.example/dev-a";
    const URL_B = "https://fire.example/dev-b";
    /** dev-a と dev-b は、別の口で起動する。全体の枠は 2 */
    const TWO_PORTS = {
      ROUTINE_FIRE_PORTS_DEV_A: JSON.stringify({ url: URL_A, token: "test-token-a" }),
      ROUTINE_FIRE_PORTS_DEV_B: JSON.stringify({ url: URL_B, token: "test-token-b" }),
      WIP_LIMIT_PER_OWNER: "9",
      WIP_LIMIT_TOTAL: "2",
      FIRE_LIMIT: "3",
      FIRE_HOLD_REFINE_AT: "1",
      FIRE_HOLD_IMPLEMENT_AT: "1",
    };

    async function go(f: Factory, issue: number, login: string): Promise<void> {
      f.github.labels.set(issue, new Set(GO));
      const w = issueLabel(issue, "next:implement", f.now);
      w.payload.sender = { login };
      w.payload.issue.user = { login };
      await f.webhook(w);
      await f.settle();
    }

    async function scene() {
      const f = await factory(TWO_PORTS);
      const [a, b] = [new FakeFire("ok"), new FakeFire("ok")];
      f.fireByUrl.set(URL_A, a);
      f.fireByUrl.set(URL_B, b);
      const started = (issues: readonly number[]) =>
        issues.filter((issue) =>
          [...a.calls, ...b.calls].some(
            (c) =>
              (JSON.parse((c.body as { text: string }).text) as { issue: number }).issue === issue,
          ),
        );
      // dev-a の口を、待たせる所まで使う
      for (const issue of [5241, 5242]) await go(f, issue, "dev-a");
      expect(started([5241, 5242])).toEqual([5241, 5242]);
      return { f, started };
    }

    it("残りの少ない口の待ちが先頭でも、口の空いている後ろの待ちが入る。先頭は口が空いた時刻に起動する", async () => {
      const { f, started } = await scene();
      await go(f, 5243, "dev-a");
      await go(f, 5244, "dev-b");
      await label(f, 5241, STOP);
      await f.settle();
      expect(started([5243, 5244])).toEqual([5244]);
      await label(f, 5242, STOP);
      await f.settle();
      expect(started([5243]), "枠は空いたが、口の残りが少ない").toEqual([]);
      await f.advance(65 * MIN);
      await f.settle();
      expect(started([5243])).toEqual([5243]);
    });

    it("どの待ちの口も残りが少なければ、並びが後ろでも、口が先に空いた待ちが入る", async () => {
      const f = await factory(TWO_PORTS);
      const [a, b] = [new FakeFire("ok"), new FakeFire("ok")];
      f.fireByUrl.set(URL_A, a);
      f.fireByUrl.set(URL_B, b);
      const toReview = async (issue: number, login: string) => {
        await go(f, issue, login);
        const { token } = await f.claim(issue, 1, `session-${issue}`);
        openPull(f, issue, SHA(issue));
        await f.done(issue, 1, "pr-created", token!);
        await f.settle();
      };
      await toReview(5252, "dev-b");
      await f.advance(20 * MIN);
      await toReview(5251, "dev-a");
      // 口の残りがあるうちに、枠が埋まっていて待ちに入る
      await go(f, 5253, "dev-a");
      await go(f, 5254, "dev-b");
      // 直しの起動で、どちらの口も残りが少なくなる
      for (const [issue, login] of [
        [5251, "dev-a"],
        [5252, "dev-b"],
      ] as const) {
        checks(f, SHA(issue), "failure");
        await go(f, issue, login);
      }
      expect([a.calls.length, b.calls.length]).toEqual([2, 2]);
      f.extraVars = { ...TWO_PORTS, WIP_LIMIT_TOTAL: "1" };
      await put(f, [5251, 5252], STOP);
      expect([a.calls.length, b.calls.length]).toEqual([2, 2]);

      await f.advance(45 * MIN);
      await f.settle();
      expect([a.calls.length, b.calls.length], "dev-b の口が先に空く").toEqual([2, 3]);
    });
  });
});

describe("触るファイルの重なりが解けたとき", () => {
  it("解けた待ちは毎時の突き合わせを待たずに起動し、まだ重なる待ちは GitHub を読まずに相手だけ新しくする", async () => {
    const f = await factory({ WIP_LIMIT_PER_OWNER: "3" });
    f.github.bodies.set(5301, estimate("src/a.ts"));
    f.github.bodies.set(5302, estimate("src/b.ts"));
    await implemented(f, 5301);
    await implemented(f, 5302);
    f.github.bodies.set(5303, estimate("src/a.ts"));
    f.github.bodies.set(5304, "## 触るファイルの見積もり\n\n- `src/a.ts`\n- `src/b.ts`\n");
    await put(f, [5303, 5304], GO);
    expect(await f.planOf(5304)).toMatchObject({ turn: "waiting", overlapWith: [5301, 5302] });
    const still = await reviews(5304);
    const calls = f.github.calls.length;

    closePull(f, 5301);
    await poke(f, 5301);
    await f.settle();
    expect(fired(f, [5303, 5304])).toEqual([5303]);
    expect(await reviews(5304)).toBe(still);
    expect(f.github.calls.slice(calls).filter((c) => c.path.includes("/issues/5304"))).toEqual([]);
    expect(await f.planOf(5304)).toMatchObject({ turn: "waiting", overlapWith: [5302] });
  });

  it("空きより多く解けたら、空きに入るものだけを見直し、残りは次に枠が空いたときに起動する", async () => {
    const f = await factory({ WIP_LIMIT_PER_OWNER: "1" });
    f.github.bodies.set(5311, estimate("src/a.ts"));
    await implemented(f, 5311);
    // 解けた後は互いに重ならないように、待ちは別のファイルを触る
    f.github.bodies.set(5311, estimate("src/"));
    await poke(f, 5311);
    await f.settle();
    for (const issue of [5312, 5313, 5314]) f.github.bodies.set(issue, estimate(`src/${issue}.ts`));
    await put(f, [5312, 5313, 5314], GO);
    const waiting = await reviews(5314);

    closePull(f, 5311);
    await poke(f, 5311);
    await f.settle();
    expect(fired(f, [5312, 5313, 5314])).toEqual([5312]);
    expect(await reviews(5314)).toBe(waiting);
    expect(await f.planOf(5314)).toMatchObject({ turn: "waiting", overlapWith: null });
    await put(f, [5312], STOP);
    expect(fired(f, [5313, 5314])).toEqual([5313]);
  });
});

describe("重なりで止めた待ちがあるところから、重なりの関門を切ったとき", () => {
  it("次に枠が空いたら、止めていた待ちも並びの順に起動する", async () => {
    const f = await factory({ WIP_LIMIT_PER_OWNER: "2" });
    f.github.bodies.set(5331, estimate("src/a.ts"));
    await implemented(f, 5331);
    await put(f, [5332], GO);
    f.github.bodies.set(5333, estimate("src/a.ts"));
    await put(f, [5333, 5334], GO);
    expect(await f.planOf(5333)).toMatchObject({ turn: "waiting", overlapWith: [5331] });

    f.extraVars = { ...f.extraVars, PLAN_OVERLAP_GATE: "false" };
    await put(f, [5332], STOP);
    expect(fired(f, [5333, 5334])).toEqual([5333]);
  });
});

describe("同じファイルを触る待ちが並んでいるとき", () => {
  it("先頭が動き出した後に枠が空いても、重なる待ちは 1 件も見直さず、重ならない待ちが入る", async () => {
    const f = await factory({ WIP_LIMIT_PER_OWNER: "2" });
    await put(f, [5321, 5322], GO);
    const same = [5323, 5324, 5325, 5326];
    for (const issue of same) f.github.bodies.set(issue, estimate("src/a.ts"));
    f.github.bodies.set(5327, estimate("src/z.ts"));
    await put(f, [...same, 5327], GO);
    await put(f, [5321], STOP);
    expect(fired(f, [...same, 5327])).toEqual([5323]);

    const rest = same.slice(1);
    const before = await Promise.all(rest.map(reviews));
    await put(f, [5322], STOP);
    expect(fired(f, [...same, 5327])).toEqual([5323, 5327]);
    expect(await Promise.all(rest.map(reviews))).toEqual(before);
    expect(await f.planOf(5326)).toMatchObject({ turn: "waiting", overlapWith: [5323] });

    await put(f, [5323], STOP);
    expect(fired(f, same)).toEqual([5323, 5324]);
  });
});

describe("始める順", () => {
  it("枠が空くたびに、直し → 急ぎ → 人が頼んだもの（優先度 → 待ちに入った順）で起動する", async () => {
    // 人ごとの上限の予備（priority:p0 だけが使える）が効かないよう、全体の上限で止める
    const f = await factory({ WIP_LIMIT_PER_OWNER: "9", WIP_LIMIT_TOTAL: "1" });
    await approvable(f, 5401);
    await put(f, [5402], GO);
    await put(f, [5403, 5404], [...GO, "priority:p2"]);
    await put(f, [5405], [...GO, "priority:p1"]);
    await put(f, [5406], [...GO, "priority:p0"]);
    checks(f, SHA(5401), "failure");
    await poke(f, 5401);
    await f.settle();
    expect(await f.planOf(5401)).toMatchObject({ turn: "waiting", job: "fix" });
    expect(fired(f, [5403, 5404, 5405, 5406])).toEqual([]);

    const order: number[] = [];
    const waiting = [5401, 5403, 5404, 5405, 5406];
    for (let running = 5402; order.length < waiting.length; running = order.at(-1)!) {
      await put(f, [running], STOP);
      const started = [];
      for (const issue of waiting)
        if (!order.includes(issue) && (await f.planOf(issue))?.turn === "ai") started.push(issue);
      expect(started, `${running} の後`).toHaveLength(1);
      order.push(...started);
    }
    expect(order).toEqual([5401, 5406, 5405, 5403, 5404]);
  });
});

describe("先頭の待ちを GitHub で読めないとき", () => {
  const ONE = { WIP_LIMIT_PER_OWNER: "9", WIP_LIMIT_TOTAL: "1" };

  type QueueRow = { issue: number; waiting_since: number | null; queue_rank: number | null };

  /** 待ちの並びと、使った回 */
  const ledgerOf = (f: Factory, issue: number) =>
    runInDurableObject(f.stub, (_i, { storage: { sql } }) => ({
      queue: sql
        .exec<QueueRow>(
          "SELECT issue, waiting_since, queue_rank FROM plan_issues WHERE issue = ?",
          issue,
        )
        .one(),
      runs: sql
        .exec("SELECT run, job FROM plan_runs WHERE issue = ? ORDER BY run", issue)
        .toArray(),
    }));

  const markedCount = (f: Factory) =>
    runInDurableObject(
      f.stub,
      (_i, { storage: { sql } }) =>
        sql
          .exec<{ n: number }>(
            "SELECT COUNT(*) AS n FROM plan_issues WHERE unreadable_since IS NOT NULL",
          )
          .one().n,
    );

  const working = async (f: Factory) =>
    (await f.stub.planSnapshot()).filter((s) => s.turn === "ai").map((s) => s.issue);

  const later = async (f: Factory, ms: number) => {
    await f.advance(ms);
    await f.settle();
  };

  it.each([
    ["404", { status: 404 }],
    ["410", { status: 410 }],
    ["番号の違う Issue", { movedTo: 5599 }],
  ])(
    "%s が返る先頭を飛ばして後ろが起動し、読めるようになった先頭は、枠を超えずに元の並びで待つ",
    async (_name, answer) => {
      const f = await factory(ONE);
      await put(f, [5501, 5502, 5503, 5504], GO);
      f.github.labels.set(5599, new Set(GO));
      f.github.unreadable.set(5502, answer);
      await put(f, [5501], STOP);
      expect(fired(f, [5502, 5503, 5504])).toEqual([5503]);

      f.github.unreadable.clear();
      await poke(f, 5502);
      await f.settle();
      expect(await working(f), "枠は 1 つのまま").toEqual([5503]);
      expect(await f.planOf(5502)).toMatchObject({ turn: "waiting" });
      await put(f, [5503], STOP);
      expect(await working(f)).toEqual([5502]);
      expect(fired(f, [5504])).toEqual([]);
    },
  );

  it("500 が続く先頭は 3 回目の失敗で飛ばし、読めるようになれば、並びも回も失わずに進む", async () => {
    const f = await factory(ONE);
    await approvable(f, 5511);
    await put(f, [5512], GO);
    checks(f, SHA(5511), "failure");
    await poke(f, 5511);
    await f.settle();
    await put(f, [5513, 5514], GO);
    const before = await ledgerOf(f, 5511);
    expect(before.runs).toHaveLength(1);
    expect(before.queue.waiting_since).not.toBeNull();

    f.github.unreadable.set(5511, { status: 500 });
    await put(f, [5512], STOP);
    await later(f, MIN);
    expect(fired(f, [5513, 5514]), "2 回目の失敗まで").toEqual([]);
    await later(f, 2 * MIN);
    expect(fired(f, [5513, 5514])).toEqual([5513]);

    f.github.unreadable.clear();
    await f.cron();
    await f.settle();
    expect(await working(f), "枠は 1 つのまま").toEqual([5513]);
    expect(await ledgerOf(f, 5511)).toEqual(before);
    await put(f, [5513], STOP);
    expect(await working(f)).toEqual([5511]);
    expect((await ledgerOf(f, 5511)).runs).toEqual([...before.runs, { run: 2, job: "fix" }]);
    expect(fired(f, [5514])).toEqual([]);
  });

  it("見つからない待ちが 2 件続いても、続く毎時の突き合わせで後ろの待ちが起動する", async () => {
    const f = await factory(ONE);
    await put(f, [5521, 5522, 5523, 5524], GO);
    for (const issue of [5522, 5523]) f.github.unreadable.set(issue, { status: 404 });
    await put(f, [5521], STOP);
    expect(fired(f, [5524]), "2 件目は、ほかを読めるまで飛ばさない").toEqual([]);
    await f.cron();
    await f.settle();
    expect(fired(f, [5522, 5523, 5524])).toEqual([5524]);
  });

  it("どの待ちも読めなければ、1 つの空きへの読みは待ちの件数によらず、毎時の突き合わせでも 1 件しか外さない", async () => {
    async function readsInOutage(waiters: number) {
      const f = await factory(ONE);
      const waiting = range(5601, waiters);
      await put(f, [5600, ...waiting], GO);
      for (const issue of waiting) f.github.unreadable.set(issue, { status: 500 });
      const before = f.github.calls.length;
      await put(f, [5600], STOP);
      await later(f, 30 * MIN);
      const read = f.github.calls
        .slice(before)
        .filter((c) => waiting.some((issue) => c.path.endsWith(`/issues/${issue}`))).length;

      f.github.unreadable.set(5600, { status: 500 });
      await f.cron();
      await later(f, 30 * MIN);
      expect(fired(f, waiting)).toEqual([]);
      expect(await markedCount(f)).toBe(1);
      return read;
    }
    // 外した先頭と、起こした次の 1 件を、3 回ずつ
    expect(await readsInOutage(3)).toBe(6);
    expect(await readsInOutage(12)).toBe(6);
  });
});
