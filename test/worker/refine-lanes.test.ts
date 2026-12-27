/**
 * リファインメントの 2 つの列（優先度・自動の範囲）と、自動で拾う 1 日の上限を、受け口から起動まで流す。値はすべて作り物
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { nextAutoPickDayAt } from "../../src/director/core/auto-pick.ts";
import { clearRecords, Factory, MIN } from "./support/factory.ts";
import { fires, label } from "./support/plan-flow.ts";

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
