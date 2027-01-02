/**
 * 分けた PR がマージされた後、残りの実装を人に聞かずに続ける扱い（docs/design/director.md の「分けた PR の残り」）。
 * 続けてよいかの場合ごとの判定は test/core/continue.test.ts が確かめる
 */
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import autoContinues from "../../queries/auto-continues.sql?raw";
import type { Director } from "../../src/director/director.ts";
import { Factory } from "./support/factory.ts";
import { iso } from "./support/inputs.ts";
import { checks, fires, GO, label, poke, SHA } from "./support/plan-flow.ts";
import { clearRecords, rows } from "./support/records.ts";

const READY = [...GO, "risk:minor", "effort:low"];
const BODY = "## 目的\n\n速くする。\n\n## 受入条件\n\n- [ ] A\n- [ ] B\n- [ ] C\n- [ ] D";
const left = (...criteria: string[]) => ({
  criteria,
  next: "次を作る",
  files: ["src/a.ts"],
  human: false,
});

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

async function created(issue: number, labels = READY): Promise<Factory> {
  const f = await Factory.create("live");
  f.github.bodies.set(issue, BODY);
  await label(f, issue, labels);
  await f.settle();
  return f;
}

/** run の実装の回を取り、PR を作って終える。答えは `/claim` の答え */
async function built(f: Factory, issue: number, run: number, extra: object) {
  const claim = await f.claim(issue, run, `session-${issue}-${run}`);
  expect(claim).toMatchObject({ claimed: true, job: "implement" });
  const ref = `claude/issue-${issue}`;
  const pull = { ref, sha: SHA(issue * 10 + run), state: "open", draft: true, mergedAt: null };
  f.github.pulls.push({ ...pull, number: issue * 10 + run } as (typeof f.github.pulls)[number]);
  expect(await f.done(issue, run, "pr-created", claim.token as string, { ...extra })).toBe(200);
  await f.settle();
  return claim;
}

async function merged(f: Factory, issue: number): Promise<void> {
  Object.assign(f.github.pulls.at(-1)!, { state: "closed", draft: false, mergedAt: iso(f.now) });
  await poke(f, issue);
  await f.settle();
}

/** .github/CODEOWNERS を読んだときの答えを替える（既定は 404） */
async function codeowners(f: Factory, answer: () => Response): Promise<void> {
  const real = f.github.fetch;
  f.github.fetch = (input, init) =>
    new Request(input, init).url.includes("/contents/.github")
      ? Promise.resolve(answer())
      : real(input, init);
  await f.attach();
}

const notes = (f: Factory, issue: number) => f.github.comments.get(issue) ?? [];

/** 続けずに人を待ち、理由が GET /state と Issue のコメントで分かる */
async function expectHeld(f: Factory, issue: number, why: string, run: number): Promise<void> {
  expect(await f.planOf(issue)).toMatchObject({ wait: "pr-merged", continueWait: why });
  expect(f.github.labelsOf(issue)).not.toContain("next:implement");
  expect(fires(f, issue)).toHaveLength(run);
  expect(notes(f, issue).filter((n) => n.includes("continue-held run="))).toHaveLength(1);
}

describe("残りを続ける", () => {
  it("人がラベルを触らずに次の実装が始まり、残りを渡す。コメントは 1 回で、人待ちにしない", async () => {
    const f = await created(21_901);
    expect(await built(f, 21_901, 1, { remaining: left("B", "C") })).not.toHaveProperty(
      "remaining",
    );
    await merged(f, 21_901);
    expect(await f.planOf(21_901)).toMatchObject({ turn: "ai", run: 2, wait: null });
    expect(f.github.labelsOf(21_901)).toContain("next:implement");
    expect(notes(f, 21_901)).toHaveLength(1);
    expect(notes(f, 21_901)[0]).toContain("- B\n- C");
    expect(await rows("SELECT * FROM turn_transitions WHERE to_turn = 'human'")).toEqual([]);

    await merged(f, 21_901);
    await f.stub.planSweep([21_901]);
    await f.settle();
    expect(fires(f, 21_901), "同じマージを 2 回受けても 1 回だけ").toHaveLength(2);
    expect(notes(f, 21_901)).toHaveLength(1);
    expect(await f.claim(21_901, 2, "session-next")).toMatchObject({
      claimed: true,
      job: "implement",
      remaining: left("B", "C"),
    });
  });

  it("2 回続けると人待ちになり、人が合図を付け直すと数え直す。回数と費用を D1 から数えられる", async () => {
    const f = await created(21_902);
    await built(f, 21_902, 1, { remaining: left("B", "C", "D") });
    await merged(f, 21_902);
    await built(f, 21_902, 2, { remaining: left("C", "D") });
    await merged(f, 21_902);
    await built(f, 21_902, 3, { remaining: left("D") });
    await merged(f, 21_902);
    await expectHeld(f, 21_902, "limit", 3);

    await label(f, 21_902, ["risk:minor", "effort:low"]);
    await f.settle();
    await label(f, 21_902, READY);
    await f.settle();
    expect(await built(f, 21_902, 4, { remaining: left("C", "D") })).not.toHaveProperty(
      "remaining",
    );
    await merged(f, 21_902);
    expect(await f.planOf(21_902)).toMatchObject({ turn: "ai", run: 5 });
    const counted = await rows<{ after_run: number; runs: number; cost_usd: number }>(
      autoContinues,
    );
    expect(counted.map((r) => [r.after_run, r.runs, r.cost_usd])).toEqual([
      [1, 1, 0],
      [2, 1, 0],
      [4, 1, 0],
    ]);
  });

  it("直しの回が作った残りでも続く", async () => {
    const f = await created(21_903);
    await built(f, 21_903, 1, {});
    checks(f, f.github.pulls.at(-1)!.sha, "failure", "success");
    await poke(f, 21_903);
    await f.settle();
    const fix = await f.claim(21_903, 2, "session-fix");
    expect(fix).toMatchObject({ claimed: true, job: "fix" });
    const extra = { remaining: left("C") };
    expect(await f.done(21_903, 2, "fixed", fix.token as string, extra)).toBe(200);
    await f.settle();
    await merged(f, 21_903);
    expect(await f.planOf(21_903)).toMatchObject({ turn: "ai", run: 3 });
  });

  it("外の人の書いた Issue でも、書き込みの権限があれば続く", async () => {
    const f = await created(21_904);
    f.github.authors.set(21_904, { login: "writer", association: "CONTRIBUTOR" });
    f.github.permissions.set("writer", "write");
    await built(f, 21_904, 1, { remaining: left("B") });
    await merged(f, 21_904);
    expect(await f.planOf(21_904)).toMatchObject({ turn: "ai", run: 2 });
  });
});

describe("続けずに人を待つ", () => {
  it.each([
    ["needs-human", { ...left("B"), human: true }],
    ["off-scope", left("無い条件")],
    ["no-remaining", { ...left("B"), files: "src/a.ts" }],
    ["guarded-files", { ...left("B"), files: ["src/guard.ts"] }],
  ])("残りのために待つ: %s", async (why, remaining) => {
    const f = await created(21_905);
    await codeowners(f, () => new Response("/src/guard.ts @owner\n"));
    await built(f, 21_905, 1, { remaining });
    await merged(f, 21_905);
    await expectHeld(f, 21_905, why, 1);
  });

  it("マージの前に人が見立てを重くした・合図を外した", async () => {
    const f = await created(21_906);
    await built(f, 21_906, 1, { remaining: left("B") });
    await label(f, 21_906, [...GO, "risk:critical", "effort:low"]);
    await merged(f, 21_906);
    await expectHeld(f, 21_906, "too-heavy", 1);

    await label(f, 21_907, READY);
    f.github.bodies.set(21_907, BODY);
    await f.settle();
    await built(f, 21_907, 1, { remaining: left("B") });
    await label(f, 21_907, ["risk:minor", "effort:low"]);
    await merged(f, 21_907);
    await expectHeld(f, 21_907, "no-signal", 1);
  });

  it("CODEOWNERS は、読む権限が無ければ待ち、一時的に読めなければ見直しをやり直す", async () => {
    const f = await created(21_912);
    await codeowners(f, () => Response.json({ message: "denied" }, { status: 403 }));
    await built(f, 21_912, 1, { remaining: left("B") });
    await merged(f, 21_912);
    await expectHeld(f, 21_912, "guarded-files", 1);

    await label(f, 21_913, READY);
    f.github.bodies.set(21_913, BODY);
    await f.settle();
    let down = true;
    await codeowners(f, () =>
      down ? new Response(null, { status: 502 }) : new Response("/src/guard.ts @owner\n"),
    );
    await built(f, 21_913, 1, { remaining: left("B") });
    await merged(f, 21_913);
    expect((await f.planOf(21_913))?.wait, "人待ちにしない").toBeNull();
    down = false;
    await f.advance(5 * 60_000);
    await f.settle();
    expect(await f.planOf(21_913)).toMatchObject({ turn: "ai", run: 2 });
  });

  it("書いた人に書き込みの権限が無い", async () => {
    const f = await created(21_908);
    f.github.authors.set(21_908, { login: "stranger", association: "NONE" });
    await built(f, 21_908, 1, { remaining: left("B") });
    await merged(f, 21_908);
    await expectHeld(f, 21_908, "untrusted-author", 1);
  });

  it("残りが前の続きから減っていない", async () => {
    const f = await created(21_909);
    await built(f, 21_909, 1, { remaining: left("B") });
    await merged(f, 21_909);
    await built(f, 21_909, 2, { remaining: left("B") });
    await merged(f, 21_909);
    await expectHeld(f, 21_909, "no-progress", 2);
  });

  it("続けると決めた後、起動を待つ間に見立てが重くなったら、起動せずに人を待つ", async () => {
    const f = await created(21_910);
    await built(f, 21_910, 1, { remaining: left("B") });
    f.github.blockedBy.set(21_910, 1);
    await merged(f, 21_910);
    expect(await f.planOf(21_910)).toMatchObject({ phase: "implement-wait", blockedBy: 1 });
    f.github.blockedBy.delete(21_910);
    await label(f, 21_910, [...GO, "risk:critical", "effort:low"]);
    await f.settle();
    await expectHeld(f, 21_910, "too-heavy", 1);
  });

  it("続きの回が、取られる前に PR の作り直しで引き上げられた後も、見立てが重くなったら人を待つ", async () => {
    const f = await created(21_914);
    await built(f, 21_914, 1, { remaining: left("B") });
    await merged(f, 21_914);
    expect(fires(f, 21_914)).toHaveLength(2);
    const pr = 900;
    const source = { pr, branch: "someone/work", base: "main", sha: "h900", issues: [21_914] };
    await runInDurableObject(f.stub, (d: Director) => d.beginRemake(source));
    await label(f, 21_914, [...GO, "risk:critical", "effort:low"]);
    await runInDurableObject(f.stub, async (d: Director) => {
      await d.moveRemake(pr, { stage: "reopening" });
      await d.moveRemake(pr, { stage: "reopened" });
    });
    await f.settle();
    await expectHeld(f, 21_914, "too-heavy", 2);
  });

  it.each([
    ["外す", [], { turn: "human", phase: "human-driven" }],
    ["整えに替える", ["next:refine"], { turn: "ai", phase: "refine-wait", run: 2 }],
    ["調査に替える", ["next:research"], { turn: "ai", phase: "research-wait", run: 2 }],
  ])("起動を待つ間に人が合図を%sと、続きをやめて人の頼みに従う", async (_, signal, after) => {
    const f = await created(21_915);
    await built(f, 21_915, 1, { remaining: left("B") });
    f.github.blockedBy.set(21_915, 1);
    await merged(f, 21_915);
    f.github.blockedBy.delete(21_915);
    await label(f, 21_915, [...signal, "risk:minor", "effort:low"]);
    await f.settle();
    expect(await f.planOf(21_915)).toMatchObject({ wait: null, continueWait: null, ...after });
    expect(notes(f, 21_915).filter((n) => n.includes("continue-held run="))).toEqual([]);
  });

  it("続きをやめた後に人が合図を付け直した実装には、前の残りを渡さない", async () => {
    const f = await created(21_916);
    await built(f, 21_916, 1, { remaining: left("B") });
    await merged(f, 21_916);
    const claim = await f.claim(21_916, 2, "session-blocked");
    expect(claim).toHaveProperty("remaining");
    expect(await f.done(21_916, 2, "blocked", claim.token as string)).toBe(200);
    await f.settle();
    await label(f, 21_916, ["risk:minor", "effort:low"]);
    await f.settle();
    f.github.bodies.set(21_916, BODY.replace("- [ ] B\n", ""));
    await label(f, 21_916, READY);
    await f.settle();
    const run = fires(f, 21_916).length;
    expect(run).toBe(3);
    const again = await f.claim(21_916, run, "session-again");
    expect(again).toMatchObject({ claimed: true, job: "implement" });
    expect(again).not.toHaveProperty("remaining");
  });

  it("残りを送らなかった回は今までどおり。理由のコメントは書かない", async () => {
    const f = await created(21_911);
    await built(f, 21_911, 1, {});
    await merged(f, 21_911);
    expect(await f.planOf(21_911)).toMatchObject({
      wait: "pr-merged",
      continueWait: "no-remaining",
    });
    expect(notes(f, 21_911)).toEqual([]);
  });
});
