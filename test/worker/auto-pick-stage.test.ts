/** 「レビューする対象」の段で、合図の無い Issue を拾うところと、1 日の上限（Issue #2051） */
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { nextAutoPickDayAt } from "../../src/director/core/auto-pick.ts";
import { Factory } from "./support/factory.ts";
import { MIN } from "./support/inputs.ts";
import { fires, label } from "./support/plan-flow.ts";
import { clearRecords } from "./support/records.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(async () => {
  await env.DB.exec("DELETE FROM repositories");
  vi.useRealTimers();
});

const MEMBER = { login: "member", association: "MEMBER" };
const STRANGER = { login: "stranger", association: "NONE" };

/** 台帳の行を重ねた後の環境変数。directorName は、行があることの印 */
const WIDE = { MERGE_MODE: "high-risk", AUTO_START_PER_DAY: "9", directorName: "main" };

async function factory(vars: Record<string, string>): Promise<Factory> {
  const f = await Factory.create("live");
  f.extraVars = vars;
  return f;
}

async function opened(f: Factory, issue: number, author = MEMBER): Promise<void> {
  f.github.authors.set(issue, author);
  await label(f, issue, []);
  await f.settle();
}

describe("広い段階", () => {
  it.each(["false", "true"])(
    "PLAN_AUTO_REFINE が %s でも合図の無い Issue を拾い、重い見立てなら整えの後に人の番で止まる",
    async (auto) => {
      const f = await factory({ ...WIDE, PLAN_AUTO_REFINE: auto });
      await opened(f, 20511);
      const { token = "", job } = await f.claim(20511, 1);
      expect(job).toBe("refine");
      await f.settle();
      const heavy = { risk: "risk:severe", effort: "effort:high", priority: "priority:p2" };
      expect(await f.done(20511, 1, "refined", token, heavy)).toBe(200);
      await f.settle();
      expect(f.github.labelsOf(20511)).toContain("next:human");
      expect(fires(f, 20511)).toHaveLength(1);
    },
  );

  it("外の人の Issue は拾わない", async () => {
    const f = await factory(WIDE);
    await opened(f, 20514, STRANGER);
    expect(fires(f, 20514)).toHaveLength(0);
  });

  it("1 日の上限に届いたら、残りは日が替わってから始まる", async () => {
    const limits = { AUTO_START_PER_DAY: "1", WIP_LIMIT_REFINE_PRIORITY_PER_OWNER: "9" };
    const f = await factory({ ...WIDE, ...limits });
    await opened(f, 20516);
    await opened(f, 20517);
    expect([fires(f, 20516).length, fires(f, 20517).length]).toEqual([1, 0]);
    await f.advanceTo(nextAutoPickDayAt(f.now) + MIN);
    await f.settle();
    expect(fires(f, 20517)).toHaveLength(1);
  });

  it("毎時の突き合わせも、台帳の行で広げたリポジトリでは合図の無い Issue を拾う", async () => {
    const { directorName: _, ...settings } = WIDE;
    const f = await factory(WIDE);
    await env.DB.prepare(
      "INSERT INTO repositories (repository, mode, settings, updated_at) VALUES (?, 'live', ?, 0)",
    )
      .bind(f.workerEnv().GITHUB_REPOSITORY, JSON.stringify(settings))
      .run();
    f.github.authors.set(20518, MEMBER);
    f.github.labels.set(20518, new Set());
    await f.cron();
    await f.settle();
    expect(fires(f, 20518)).toHaveLength(1);
  });
});

describe("標準と読む", () => {
  it.each([
    { name: "1 日の上限が無い", vars: { MERGE_MODE: "high-risk", directorName: "main" } },
    { name: "振る舞いの変更", vars: { ...WIDE, MERGE_MODE: "behavior" } },
    { name: "台帳に行が無い", vars: { MERGE_MODE: "high-risk", AUTO_START_PER_DAY: "9" } },
  ])("$name なら拾わない", async ({ vars }) => {
    const f = await factory(vars);
    await opened(f, 20521);
    expect(fires(f, 20521)).toHaveLength(0);
  });

  it("標準に戻すと、上限で待っていた Issue は、日が替わっても始まらない", async () => {
    const limits = { AUTO_START_PER_DAY: "1", WIP_LIMIT_REFINE_PRIORITY_PER_OWNER: "9" };
    const f = await factory({ ...WIDE, ...limits });
    await opened(f, 20522);
    await opened(f, 20523);
    f.extraVars = { ...f.extraVars, MERGE_MODE: "behavior" };
    await f.advanceTo(nextAutoPickDayAt(f.now) + MIN);
    await f.settle();
    expect(fires(f, 20523)).toHaveLength(0);
  });
});
