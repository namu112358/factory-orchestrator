/**
 * リファインメントの 2 つの列（優先度・自動の範囲）と、自動で拾う 1 日の上限を、受け口から起動まで流す。値はすべて作り物
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { nextAutoPickDayAt } from "../../src/director/core/auto-pick.ts";
import { OWNER_LIMITS } from "../../src/dispatch/core/owner-limits.ts";
import { Factory } from "./support/factory.ts";
import { MIN } from "./support/inputs.ts";
import { fires, label } from "./support/plan-flow.ts";
import { clearRecords } from "./support/records.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

const SCOPE = ["priority:p2", "risk:minor", "effort:low"];

async function factory(vars: Record<string, string> = {}): Promise<Factory> {
  const f = await Factory.create("live");
  f.extraVars = { PLAN_AUTO_REFINE: "true", ...vars };
  return f;
}

async function put(f: Factory, issues: readonly number[], labels: string[]): Promise<void> {
  for (const issue of issues) {
    await label(f, issue, labels);
    await f.settle();
  }
}

const fired = (f: Factory, issues: readonly number[]) =>
  issues.filter((issue) => fires(f, issue).length > 0);

describe("リファインメントの 2 つの列", () => {
  it("自動の範囲は 2 本・範囲の外と見立ての無いものは 1 本まで起動し、残りはそれぞれの列で待つ", async () => {
    const f = await factory();
    await put(f, [61301, 61302, 61303], SCOPE);
    expect(fired(f, [61301, 61302, 61303])).toEqual([61301, 61302]);
    expect(await f.planOf(61303)).toMatchObject({ turn: "waiting", slot: "refine-scope" });
    await put(f, [61304], ["priority:p1", "risk:severe"]);
    await put(f, [61305], ["priority:p3"]);
    expect(fired(f, [61304, 61305])).toEqual([61304]);
    expect(await f.planOf(61305)).toMatchObject({ turn: "waiting", slot: "refine-priority" });
  });

  it("優先度の列の枠が空いていても、自動の範囲の待ちには貸さない", async () => {
    const f = await factory({ WIP_LIMIT_REFINE_SCOPE_PER_OWNER: "1" });
    await put(f, [61311, 61312], SCOPE);
    expect(fired(f, [61311, 61312])).toEqual([61311]);
  });

  it("動いている回は、途中で見立てが変わっても、起動したときの列で数える", async () => {
    const f = await factory({ WIP_LIMIT_REFINE_SCOPE_PER_OWNER: "1" });
    await put(f, [61321], ["priority:p3"]);
    await put(f, [61321], SCOPE);
    expect(await f.planOf(61321)).toMatchObject({ turn: "ai", slot: "refine-priority" });
    await put(f, [61322], SCOPE);
    await put(f, [61323], ["priority:p3"]);
    expect(fired(f, [61322, 61323])).toEqual([61322]);
  });
});

describe("人が急がせた Issue（priority:p0。Issue #616）", () => {
  it("優先度の列が埋まっていても 1 本だけ起動し、2 本めと急がせていない待ちは待つ", async () => {
    const f = await factory();
    await put(f, [61601], ["priority:p1"]);
    await put(f, [61602], ["priority:p2"]);
    await put(f, [61603, 61604], ["priority:p0", "risk:severe"]);
    expect(fired(f, [61601, 61602, 61603, 61604])).toEqual([61601, 61603]);
  });

  it("起動の口の残りが少なくても、1 日の上限に届いていても待たせない", async () => {
    const f = await factory({
      FIRE_LIMIT: "2",
      FIRE_HOLD_REFINE_AT: "1",
      PLAN_AUTO_PICK_PER_DAY: "1",
      WIP_LIMIT_REFINE_PRIORITY_PER_OWNER: "3",
    });
    await put(f, [61611], ["priority:p1"]);
    await put(f, [61612], ["priority:p1"]);
    await put(f, [61613], ["priority:p0"]);
    expect(fired(f, [61611, 61612, 61613])).toEqual([61611, 61613]);
  });
});

describe("枠の上限を変えたとき", () => {
  /** 枠の待ちとは関係の無い Issue の出来事 */
  const elsewhere = (f: Factory) => put(f, [61399], ["next:human"]);

  it("増やすと、枠が空かなくても、次の出来事で待ちを起動する", async () => {
    const f = await factory({ WIP_LIMIT_PER_OWNER: "1", WIP_LIMIT_REFINE_SCOPE_PER_OWNER: "1" });
    const implement = [61391, 61392, 61393];
    await put(f, implement, ["next:implement"]);
    await put(f, [61394, 61395], SCOPE);
    await elsewhere(f);
    expect(fired(f, [...implement, 61394, 61395])).toEqual([61391, 61394]);

    f.extraVars["WIP_LIMIT_PER_OWNER"] = "2";
    await elsewhere(f);
    expect(fired(f, implement)).toEqual([61391, 61392]);
    expect(fired(f, [61395]), "増やしていない列").toEqual([]);
    f.extraVars["WIP_LIMIT_REFINE_SCOPE_PER_OWNER"] = "2";
    await elsewhere(f);
    expect(fired(f, [61395])).toEqual([61395]);
  });

  it("減らしても動いている回は止めず、減らした数を下回るまで次を起動しない", async () => {
    const f = await factory({ WIP_LIMIT_PER_OWNER: "2" });
    const issues = [61396, 61397, 61398];
    await put(f, issues, ["next:implement"]);
    f.extraVars["WIP_LIMIT_PER_OWNER"] = "1";
    await elsewhere(f);
    expect(await f.planOf(61396)).toMatchObject({ turn: "ai" });
    expect(await f.planOf(61397)).toMatchObject({ turn: "ai" });
    await put(f, [61396], ["next:human"]);
    expect(fired(f, issues)).toEqual([61396, 61397]);
    await put(f, [61397], ["next:human"]);
    expect(fired(f, issues)).toEqual(issues);
  });

  it("人が自分の数を減らすと、その人の待ちを止め、戻すと次の出来事で起動する", async () => {
    const f = await factory({ WIP_LIMIT_PER_OWNER: "2" });
    // D1 から読んで重ねるところは、scope.test.ts で確かめる
    const vars = f.extraVars as Record<string, unknown>;
    vars[OWNER_LIMITS] = [{ login: "someone", kind: "implement", max: 1, registered: false }];
    const issues = [61381, 61382, 61383];
    await put(f, issues, ["next:implement"]);
    expect(fired(f, issues)).toEqual([61381]);

    delete vars[OWNER_LIMITS];
    await elsewhere(f);
    expect(fired(f, issues)).toEqual([61381, 61382]);
  });
});

describe("枠が空いたときに見直す待ち", () => {
  const reviews = async (issue: number) =>
    (
      await env.DB.prepare("SELECT COUNT(*) AS n FROM plan_shadow WHERE issue = ?")
        .bind(issue)
        .first<{ n: number }>()
    )?.n;

  it("空きに入るリファインメントだけを見直し、それが起動しなければ次を見直す", async () => {
    const f = await factory({ WIP_LIMIT_REFINE_SCOPE_PER_OWNER: "1" });
    const [running, next, second, third] = [61351, 61352, 61353, 61354] as const;
    await put(f, [running, next, second, third], SCOPE);
    expect(fired(f, [running, next, second, third])).toEqual([running]);
    const before = await reviews(third);

    // 次に入るはずの Issue は、もう人が持っている（その知らせは届いていない）
    f.github.labels.set(next, new Set([...SCOPE, "next:human"]));
    await put(f, [running], [...SCOPE, "next:human"]);

    expect(fired(f, [next, second, third])).toEqual([second]);
    expect(await reviews(third), "空きに入らない待ちは見直さない").toBe(before);
  });

  it.each([
    ["列が変わった", ["priority:p2", "risk:severe", "effort:low"]],
    ["並びの順が下がった", ["priority:p3", "risk:minor", "effort:low"]],
    ["仕事が実装に変わった", [...SCOPE, "next:implement"]],
  ])("空きに入るはずの待ちの%sときも、次を見直して起動する", async (_, changed) => {
    const f = await factory({ WIP_LIMIT_REFINE_SCOPE_PER_OWNER: "1" });
    await put(f, [61361], ["priority:p3"]);
    await put(f, [61362, 61363, 61364], SCOPE);
    expect(fired(f, [61362, 61363, 61364])).toEqual([61362]);
    f.github.labels.set(61363, new Set(changed));
    await put(f, [61362], [...SCOPE, "next:human"]);
    expect(fired(f, [61364])).toEqual([61364]);
  });

  it("空きに入るはずの待ちが、もう一方の列の枠で起動しても、次を見直して起動する", async () => {
    const f = await factory({ WIP_LIMIT_REFINE_SCOPE_PER_OWNER: "1" });
    await put(f, [61381, 61382, 61383], SCOPE);
    f.github.labels.set(61382, new Set(["priority:p2", "risk:severe", "effort:low"]));
    await put(f, [61381], [...SCOPE, "next:human"]);
    expect(fired(f, [61382, 61383])).toEqual([61382, 61383]);
  });

  it("起動の口の残りが少ない間に枠が空いても、口が空いた時刻に起動する", async () => {
    const f = await factory({
      FIRE_LIMIT: "4",
      FIRE_HOLD_REFINE_AT: "2",
      FIRE_HOLD_IMPLEMENT_AT: "1",
    });
    await put(f, [61371, 61372], ["priority:p3"]);
    await put(f, [61373], ["next:implement"]);
    expect(fired(f, [61371, 61372, 61373])).toEqual([61371, 61373]);
    await put(f, [61371, 61373], ["next:human"]);
    expect(fired(f, [61372])).toEqual([]);
    await f.advance(65 * MIN);
    await f.settle();
    expect(fired(f, [61372])).toEqual([61372]);
  });
});

describe("自動で拾う 1 日の上限（PLAN_AUTO_PICK_PER_DAY）", () => {
  const WIDE = { WIP_LIMIT_REFINE_SCOPE_PER_OWNER: "9" };

  it("上限に届いたら、人が頼んだものだけを起動し、日が替わったら続きを拾う", async () => {
    const f = await factory({ ...WIDE, PLAN_AUTO_PICK_PER_DAY: "1" });
    await put(f, [61331, 61332, 61333], SCOPE);
    expect(fired(f, [61331, 61332, 61333])).toEqual([61331]);
    expect(await f.planOf(61332)).toMatchObject({ phase: "refine-wait", turn: "waiting" });
    await put(f, [61334], [...SCOPE, "next:refine"]);
    expect(fired(f, [61334])).toEqual([61334]);

    const midnight = nextAutoPickDayAt(f.now);
    await f.advanceTo(midnight - MIN);
    await f.settle();
    expect(fired(f, [61332, 61333])).toEqual([]);
    await f.advanceTo(midnight + MIN);
    await f.settle();
    expect(fired(f, [61332, 61333])).toEqual([61332]);
  });

  it("置かなければ、枠の空きだけで拾う", async () => {
    const f = await factory(WIDE);
    await put(f, [61341, 61342, 61343], SCOPE);
    expect(fired(f, [61341, 61342, 61343])).toEqual([61341, 61342, 61343]);
  });
});
