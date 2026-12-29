/**
 * レビュー役の設定（REVIEW_CHECK）を、受け口からオーケストレーターの見直しまで通して確かめる。値はすべて作り物。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clearRecords, Factory } from "./support/factory.ts";
import { implemented, poke, pullOf, SHA } from "./support/plan-flow.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

const done = (name: string, slug?: string) => ({
  name,
  status: "completed",
  conclusion: "success",
  ...(slug === undefined ? {} : { app: { slug } }),
});

async function reviewed(issue: number, setting: string | null, runs: unknown[]): Promise<Factory> {
  const f = await Factory.create("live");
  if (setting !== null) f.extraVars = { REVIEW_CHECK: setting };
  await implemented(f, issue);
  f.github.checks.set(SHA(issue), runs as never);
  await poke(f, issue);
  await f.settle();
  return f;
}

describe("REVIEW_CHECK", () => {
  it("none なら、CI だけで Ready にする", async () => {
    const f = await reviewed(9901, "none", [done("check"), done("pr-title")]);
    expect(await f.planOf(9901)).toMatchObject({ phase: "approve-wait" });
    expect(pullOf(f, 9901)?.draft).toBe(false);
  });

  it("別の App を書けば、その App の合否で Ready にする", async () => {
    const f = await reviewed(9902, "review-app/verdict", [
      done("check"),
      done("pr-title"),
      done("verdict", "review-app"),
    ]);
    expect(await f.planOf(9902)).toMatchObject({ phase: "approve-wait" });
    expect(pullOf(f, 9902)?.draft).toBe(false);
  });

  it("レビューが先に通っても、CI_CHECK_NAMES のチェックが付くまでは draft のまま。付いて通れば Ready にする", async () => {
    const early = [done("pr-title"), done("pullfrog-approval", "pullfrog")];
    const f = await reviewed(9904, null, early);
    expect(await f.planOf(9904)).toMatchObject({ phase: "review-wait" });
    expect(pullOf(f, 9904)?.draft).toBe(true);
    f.github.checks.set(SHA(9904), [...early, done("check")] as never);
    await poke(f, 9904);
    await f.settle();
    expect(await f.planOf(9904)).toMatchObject({ phase: "approve-wait" });
    expect(pullOf(f, 9904)?.draft).toBe(false);
  });

  it("設定が無ければ、Pullfrog の合否を待つ", async () => {
    const f = await reviewed(9903, null, [done("check"), done("pr-title")]);
    expect(await f.planOf(9903)).toMatchObject({ phase: "review-wait" });
    expect(pullOf(f, 9903)?.draft).toBe(true);
  });
});

describe("IGNORED_CHECKS", () => {
  const passed = [done("check"), done("pr-title"), done("pullfrog-approval", "pullfrog")];
  const codacy = {
    ...done("Codacy Static Code Analysis", "codacy-production"),
    conclusion: "action_required",
  };

  it("外した App のチェックが落ちても、直しを起動せずに Ready にする。設定が無ければ直しに回す", async () => {
    const f = await Factory.create("live");
    f.extraVars = { IGNORED_CHECKS: codacy.name };
    await implemented(f, 9905);
    f.github.checks.set(SHA(9905), [...passed, codacy] as never);
    await poke(f, 9905);
    await f.settle();
    expect(await f.planOf(9905)).toMatchObject({ phase: "approve-wait" });
    expect(pullOf(f, 9905)?.draft).toBe(false);

    const unset = await reviewed(9906, null, [...passed, codacy]);
    expect(await unset.planOf(9906)).toMatchObject({ phase: "fix-wait" });
    expect(pullOf(unset, 9906)?.draft).toBe(true);
  });
});
