/**
 * 分けた PR の残り（`/done` の remaining）と、実装を始めたときの Issue の控えを、オーケストレーターの台帳に置く扱い。
 * 置いたものを読んで続きを始める動きは、まだ無い。
 */
import { runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Director } from "../../src/director/director.ts";
import { START_DEADLINE_MS } from "../../src/flow/core/rules.ts";
import { Factory } from "./support/factory.ts";
import { iso } from "./support/inputs.ts";
import { checks, GO, label, openPull, poke, pullOf, SHA, start } from "./support/plan-flow.ts";
import { clearRecords } from "./support/records.ts";

const LEFT = { criteria: ["A が動く"], next: "A を作る", files: ["src/a.ts"], human: false };
const LESS = { ...LEFT, next: "A の残りを作る" };
const BODY = "## 目的\n\n速くする。\n\n## 受入条件\n\n- [ ] A が動く";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

type Row = {
  remaining: string | null;
  started_body: string | null;
  started_labels: string | null;
};

async function kept(f: Factory, issue: number) {
  const row = await runInDurableObject(f.stub, (_instance: Director, ds) =>
    ds.storage.sql
      .exec<Row>(
        "SELECT remaining, started_body, started_labels FROM plan_issues WHERE issue = ?",
        issue,
      )
      .one(),
  );
  const read = (raw: string | null): unknown => (raw === null ? null : JSON.parse(raw));
  return {
    remaining: read(row.remaining),
    body: row.started_body,
    labels: read(row.started_labels),
  };
}

/** 実装の回が PR を作って終える。答えの合言葉は、呼び直しに使う */
async function made(f: Factory, issue: number, extra: object): Promise<string> {
  const token = await start(f, issue);
  openPull(f, issue, SHA(issue));
  expect(await f.done(issue, 1, "pr-created", token, { ...extra })).toBe(200);
  await f.settle();
  return token;
}

/** CI が落ち、直しの回が直して終える */
async function fixed(f: Factory, issue: number, run: number, extra: object): Promise<void> {
  const pull = pullOf(f, issue)!;
  checks(f, pull.sha, "failure", "success");
  await poke(f, issue);
  await f.settle();
  const claim = await f.claim(issue, run, `session-fix-${run}`);
  expect(claim).toMatchObject({ claimed: true, job: "fix" });
  pull.sha = SHA(issue * 10 + run);
  expect(await f.done(issue, run, "fixed", claim.token as string, { ...extra })).toBe(200);
  await f.settle();
}

describe("/done の remaining", () => {
  it("/claim の答えに、受けられる印がある", async () => {
    const f = await Factory.create("live");
    await label(f, 21_801, GO);
    await f.settle();
    expect(await f.claim(21_801, 1)).toMatchObject({ claimed: true, accepts_remaining: true });
  });

  it("送った残りを置き、直しの回が送り直すと替わる。何も送らない直しでは替わらない", async () => {
    const f = await Factory.create("live");
    await made(f, 21_802, { remaining: LEFT });
    expect((await kept(f, 21_802)).remaining).toEqual(LEFT);
    await fixed(f, 21_802, 2, {});
    expect((await kept(f, 21_802)).remaining).toEqual(LEFT);
    await fixed(f, 21_802, 3, { remaining: LESS });
    expect((await kept(f, 21_802)).remaining).toEqual(LESS);
  });

  it("形が合わなくても受け、残りは無いものにする", async () => {
    const f = await Factory.create("live");
    await made(f, 21_803, { remaining: { ...LEFT, human: "false" } });
    expect((await kept(f, 21_803)).remaining).toBeNull();
    await made(f, 21_804, { remaining: LEFT });
    await fixed(f, 21_804, 2, { remaining: "A が残っている" });
    expect((await kept(f, 21_804)).remaining).toBeNull();
  });

  it("同じ /done を、違う残りで呼び直しても、先に受けた残りのまま", async () => {
    const f = await Factory.create("live");
    const token = await made(f, 21_805, { remaining: LEFT });
    expect(await f.done(21_805, 1, "pr-created", token, { remaining: LESS })).toBe(200);
    expect((await kept(f, 21_805)).remaining).toEqual(LEFT);
  });
});

describe("実装を始めたときの控え", () => {
  const LABELED = ["effort:low", ...GO, "risk:minor"];

  it("最初の実装の本文とラベルを置き、出し直しと直しの回では替えない", async () => {
    const f = await Factory.create("live");
    f.github.bodies.set(21_806, BODY);
    await label(f, 21_806, LABELED);
    await f.settle();
    const first = { remaining: null, body: BODY, labels: LABELED };
    expect(await kept(f, 21_806)).toEqual(first);

    f.github.bodies.set(21_806, `${BODY}\n- [ ] B が動く`);
    f.github.labels.set(21_806, new Set([...GO, "risk:severe", "effort:low"]));
    await f.advance(START_DEADLINE_MS + 60_000);
    const claim = await f.claim(21_806, 2, "session-again");
    expect(claim).toMatchObject({ claimed: true, job: "implement" });
    expect(await kept(f, 21_806)).toEqual(first);

    openPull(f, 21_806, SHA(21_806));
    expect(await f.done(21_806, 2, "pr-created", claim.token as string)).toBe(200);
    await f.settle();
    await fixed(f, 21_806, 3, {});
    expect(await kept(f, 21_806)).toEqual(first);
  });

  it("マージの後に人が合図を付け直したら、前の残りを消して控え直す", async () => {
    const f = await Factory.create("live");
    f.github.bodies.set(21_807, BODY);
    await made(f, 21_807, { remaining: LEFT });
    const pull = pullOf(f, 21_807)!;
    Object.assign(pull, { state: "closed", draft: false, mergedAt: iso(f.now) });
    await poke(f, 21_807);
    await f.settle();
    expect(await f.planOf(21_807)).toMatchObject({ phase: "human-wait", wait: "pr-merged" });
    expect((await kept(f, 21_807)).remaining).toEqual(LEFT);

    await label(f, 21_807, []);
    await f.settle();
    f.github.bodies.set(21_807, "書き直した");
    await label(f, 21_807, GO);
    await f.settle();
    expect(await f.planOf(21_807)).toMatchObject({ turn: "ai", run: 2, job: "implement" });
    expect(await kept(f, 21_807)).toEqual({ remaining: null, body: "書き直した", labels: GO });
  });
});
