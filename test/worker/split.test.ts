/**
 * 大きい Issue を分ける案（`/done` の split）と、認めた後に子の Issue を作るところ。受け口からキュー・受け手・偽の GitHub まで通す。
 * 値はすべて作り物
 */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { nextAutoPickDayAt } from "../../src/director/core/auto-pick.ts";
import type { Director } from "../../src/director/director.ts";
import { GITHUB_SYNC_MAX_ATTEMPTS } from "../../src/dispatch/core/dispatch.ts";
import { Factory } from "./support/factory.ts";
import { FAKE_ID_BASE, FAKE_REPOSITORY } from "./support/fake-github.ts";
import { HOUR, MIN } from "./support/inputs.ts";
import { failOnce, fires, GO, label, sweepOver } from "./support/plan-flow.ts";
import { clearRecords, rows } from "./support/records.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

const work = { goal: "使えるようにする", tasks: ["足す"], acceptance: ["テストが通る"] };
const child = (key: string, after: string[] = []) => ({
  key,
  title: `${key} を足す`,
  ...work,
  after,
  risk: "risk:moderate",
  effort: "effort:medium",
});
const PLAN = {
  children: [child("api", ["store"]), child("store")],
  covers: [{ criterion: "登録できる", by: ["store", "api"] }],
};
const REST_PLAN = {
  children: [child("store")],
  rest: work,
  covers: [{ criterion: "登録できる", by: ["store", "rest"] }],
};

/** 整えの回を取って、合言葉を返す */
async function refining(f: Factory, issue: number, labels = ["priority:p2"]): Promise<string> {
  await label(f, issue, [...labels, "next:refine"]);
  f.github.bodies.set(issue, "元の本文");
  await f.settle();
  const claim = await f.claim(issue, 1);
  expect(claim).toMatchObject({ claimed: true, job: "refine" });
  await f.settle();
  return claim.token ?? "";
}

/** 案を出して答え待ちにし、案の番号を返す */
async function propose(
  f: Factory,
  issue: number,
  plan: object = PLAN,
  labels?: string[],
): Promise<string> {
  const token = await refining(f, issue, labels);
  expect(await f.done(issue, 1, "blocked", token, { split: plan })).toBe(200);
  await f.settle();
  return planIdOf(f, issue);
}

const planIdOf = (f: Factory, issue: number): string =>
  /^ {2}\/split ([0-9a-f]{12})$/mu.exec(f.github.comments.get(issue)?.at(-1) ?? "")?.[1] ?? "";

async function comment(f: Factory, issue: number, body: string, login = "boss"): Promise<void> {
  const at = new Date(f.now).toISOString();
  const r = await f.webhook({
    event: "issue_comment",
    payload: {
      action: "created",
      issue: {
        number: issue,
        updated_at: at,
        user: { login: "someone" },
        assignees: [],
        labels: f.github.labelsOf(issue).map((name) => ({ name })),
      },
      comment: {
        id: 900_000,
        created_at: at,
        user: { login, type: "User" },
        author_association: "OWNER",
        body,
      },
      sender: { login },
    },
  });
  expect(r.status).toBe(200);
}

async function live(): Promise<Factory> {
  const f = await Factory.create("live");
  f.github.permissions.set("boss", "admin");
  return f;
}

const numbers = (f: Factory) =>
  new Map(f.github.created.map((c) => [c.title.split(" ")[0], c.number]));

describe("/done の split", () => {
  it("案をコメントして答え待ちにし、認めるまで Issue を 1 つも作らない", async () => {
    const f = await live();
    const id = await propose(f, 9801);
    expect(id).not.toBe("");
    expect(f.github.labelsOf(9801)).toContain("state:needs-answer");
    expect(await f.planOf(9801)).toMatchObject({ phase: "human-wait", wait: "answer" });
    await f.advance(2 * HOUR);
    await f.settle();
    expect(f.github.created).toEqual([]);
  });

  it("形の合わない案・blocked でない終わり方・親の有無と rest の食い違いは 400 で、回は終わらない", async () => {
    const f = await live();
    const token = await refining(f, 9802);
    const send = (split: unknown, outcome = "blocked") =>
      f.done(9802, 1, outcome, token, { split });
    expect(await send({ children: [] })).toBe(400);
    expect(await send(PLAN, "refined")).toBe(400);
    expect(await send(REST_PLAN)).toBe(400);
    f.github.parents.set(9802, 9800);
    f.github.labels.set(9800, new Set(["type:epic"]));
    expect(await send(PLAN)).toBe(400);
    expect(f.github.comments.get(9802)).toBeUndefined();
    expect(await send(REST_PLAN)).toBe(200);
  });

  it("整えの回でなければ 409", async () => {
    const f = await live();
    await label(f, 9803, GO);
    await f.settle();
    const { token = "" } = await f.claim(9803, 1);
    expect(await f.done(9803, 1, "blocked", token, { split: PLAN })).toBe(409);
  });

  it("コメントを書けなければ 502 で、呼び直すと 1 つだけ書く。受けた後の呼び直しでは書かない", async () => {
    const f = await live();
    const token = await refining(f, 9804);
    f.github.failNext = { count: 1, status: 502 };
    const send = () => f.done(9804, 1, "blocked", token, { split: PLAN });
    expect(await send()).toBe(502);
    expect(await send()).toBe(200);
    expect(await send()).toBe(200);
    expect(f.github.comments.get(9804)).toHaveLength(1);
  });
});

describe("認めるコメント", () => {
  it("案のとおりの子・親・前提を作り、元の Issue を Epic にして、回を起こさない", async () => {
    const f = await live();
    const id = await propose(f, 9811);
    const fired = f.fire.fired;
    await comment(f, 9811, `/split ${id}`);
    await f.settle();
    const made = numbers(f);
    const api = made.get("api") ?? 0;
    const store = made.get("store") ?? 0;
    expect(f.github.created).toHaveLength(2);
    expect(f.github.dependencies.get(api)).toEqual([store]);
    expect(f.github.dependencies.get(store)).toBeUndefined();
    expect([f.github.parents.get(api), f.github.parents.get(store)]).toEqual([9811, 9811]);
    expect(f.github.labelsOf(api)).toEqual([
      "effort:medium",
      "next:refine",
      "priority:p2",
      "risk:moderate",
    ]);
    // 前提と優先度が付くまで、自動で拾われないように止めておく
    expect(f.github.created.every((c) => c.labels.includes("next:human"))).toBe(true);
    const onApi = f.github.writes.filter((w) => w.path.includes(`/issues/${api}/`));
    expect(onApi.at(-1)).toMatchObject({ method: "DELETE" });
    expect(onApi.at(-1)?.path).toMatch(/next(:|%3A)human$/u);
    expect(f.github.labelsOf(9811)).toEqual(["priority:p2", "type:epic"]);
    await f.advance(2 * HOUR);
    await f.settle();
    expect(f.fire.fired).toBe(fired);
    expect(f.github.labelsOf(9811)).toEqual(["priority:p2", "type:epic"]);
  });

  it("同じコメントを何度書いても、子は増えない", async () => {
    const f = await live();
    const id = await propose(f, 9812);
    for (let i = 0; i < 2; i++) await comment(f, 9812, `/split ${id}`);
    await f.settle();
    await comment(f, 9812, `/split ${id}`);
    await f.settle();
    expect(f.github.created).toHaveLength(2);
  });

  it("Epic の子なら、孫でなく兄弟を足し、元の Issue を狭めて兄弟の後にする", async () => {
    const f = await live();
    f.github.labels.set(9800, new Set(["type:epic"]));
    f.github.parents.set(9813, 9800);
    const id = await propose(f, 9813, REST_PLAN);
    await comment(f, 9813, `/split ${id}`);
    await f.settle();
    const store = numbers(f).get("store") ?? 0;
    expect(f.github.parents.get(store)).toBe(9800);
    expect(f.github.dependencies.get(9813)).toEqual([store]);
    expect(f.github.bodies.get(9813)).toContain("元の本文");
    expect(f.github.bodies.get(9813)).toContain("## 受入条件");
    expect(f.github.labelsOf(9813)).not.toContain("type:epic");
    expect(f.github.labelsOf(9813)).not.toContain("state:needs-answer");
  });

  it("書き込みの権限が無い人のコメントでは作らず、整えもやり直さない", async () => {
    const f = await live();
    const id = await propose(f, 9814);
    await comment(f, 9814, `/split ${id}`, "someone");
    await f.settle();
    expect(f.github.created).toEqual([]);
    expect(f.github.labelsOf(9814)).toContain("state:needs-answer");
  });

  it("ふつうの文のコメントなら案を作り直し、前の案では作らない", async () => {
    const f = await live();
    const old = await propose(f, 9815);
    await comment(f, 9815, "api をもっと小さく");
    await f.settle();
    const claim = await f.claim(9815, 2);
    expect(claim).toMatchObject({ claimed: true, job: "refine" });
    expect(await f.done(9815, 2, "blocked", claim.token ?? "", { split: PLAN })).toBe(200);
    await f.settle();
    const next = planIdOf(f, 9815);
    expect(next).not.toBe(old);
    await comment(f, 9815, `/split ${old}`);
    await f.settle();
    expect(f.github.created).toEqual([]);
    expect(f.github.comments.get(9815)?.at(-1)).toContain("新しい案");
    await comment(f, 9815, `/split ${next}`);
    await f.settle();
    expect(f.github.created).toHaveLength(2);
  });

  it("案を出した後に親が変わったら、作らずに知らせる", async () => {
    const f = await live();
    const id = await propose(f, 9818);
    f.github.labels.set(9800, new Set(["type:epic"]));
    f.github.parents.set(9818, 9800);
    await comment(f, 9818, `/split ${id}`);
    await f.settle();
    expect(f.github.created).toEqual([]);
    expect(f.github.comments.get(9818)?.at(-1)).toContain("親の Issue が変わりました");
  });

  it("分けてできた子は、もう分けられない", async () => {
    const f = await live();
    const id = await propose(f, 9816);
    await comment(f, 9816, `/split ${id}`);
    await f.settle();
    const store = numbers(f).get("store") ?? 0;
    const token = await refining(f, store);
    expect(await f.done(store, 1, "blocked", token, { split: REST_PLAN })).toBe(409);
  });

  it("影では、認めても作らない", async () => {
    const f = await live();
    const id = await propose(f, 9817);
    f.mode = "shadow";
    await comment(f, 9817, `/split ${id}`);
    await f.settle();
    expect(f.github.created).toEqual([]);
  });
});

describe("自動で進める範囲の Issue", () => {
  const whole = { risk: "risk:moderate", effort: "effort:medium" };
  const AUTO = { ...PLAN, whole };

  it("認めるコメントを待たずに、子を作って元の Issue を Epic にし、回を起こさない", async () => {
    const f = await live();
    await propose(f, 9851, AUTO);
    expect(f.github.comments.get(9851)?.at(-1)).toContain("承認を待たずに分けます");
    const fired = f.fire.fired;
    await f.advance(HOUR);
    await f.settle();
    expect(f.github.created).toHaveLength(2);
    expect(f.github.labelsOf(9851)).toEqual(["priority:p2", "type:epic"]);
    expect(f.fire.fired).toBe(fired);
    expect(await rows("SELECT approved_by FROM issue_splits WHERE issue = ?", 9851)).toEqual([
      { approved_by: "(auto)" },
    ]);
  });

  it("Epic の子なら、兄弟を足して元の Issue を狭める", async () => {
    const f = await live();
    f.github.labels.set(9800, new Set(["type:epic"]));
    f.github.parents.set(9852, 9800);
    await propose(f, 9852, { ...REST_PLAN, whole });
    await f.advance(HOUR);
    await f.settle();
    const store = numbers(f).get("store") ?? 0;
    expect(f.github.parents.get(store)).toBe(9800);
    expect(f.github.dependencies.get(9852)).toEqual([store]);
    expect(f.github.labelsOf(9852)).not.toContain("state:needs-answer");
  });

  it.each([
    { name: "手間が範囲の外", plan: { ...PLAN, whole: { ...whole, effort: "effort:high" } } },
    { name: "危険度が範囲の外", plan: { ...PLAN, whole: { ...whole, risk: "risk:severe" } } },
    { name: "付いているラベルのほうが重い", plan: AUTO, labels: ["risk:severe"] },
    {
      name: "子の危険度が範囲の外",
      plan: { ...AUTO, children: [child("api"), { ...child("store"), risk: "risk:severe" }] },
    },
    { name: "見立てが無い", plan: PLAN },
  ])("$name なら、人が認めるまで作らない", async ({ plan, labels }) => {
    const f = await live();
    const id = await propose(f, 9853, plan, labels);
    expect(f.github.comments.get(9853)?.at(-1)).toContain("### 決めてください");
    await f.advance(HOUR);
    await f.settle();
    expect(f.github.created).toEqual([]);
    await comment(f, 9853, `/split ${id}`);
    await f.settle();
    expect(f.github.created).toHaveLength(2);
  });

  it("頼みを積めなければ 502 で回は終わらず、呼び直すと、コメントを増やさずに分ける", async () => {
    const f = await live();
    const token = await refining(f, 9854);
    f.queueDown = true;
    expect(await f.done(9854, 1, "blocked", token, { split: AUTO })).toBe(502);
    f.queueDown = false;
    expect(await f.done(9854, 1, "blocked", token, { split: AUTO })).toBe(200);
    await f.settle();
    await f.advance(HOUR);
    await f.settle();
    expect(f.github.comments.get(9854)).toHaveLength(1);
    expect(f.github.created).toHaveLength(2);
  });

  it("分ける前に人が注文を書いたら、その案では作らない", async () => {
    const f = await live();
    await propose(f, 9855, AUTO);
    await comment(f, 9855, "api をもっと小さく");
    await f.settle();
    await f.advance(HOUR);
    await f.settle();
    expect(f.github.created).toEqual([]);
  });

  it("注文の後の回が質問で止まっても、前の回の案では作らず、その質問の答え待ちを外さない", async () => {
    const f = await live();
    await propose(f, 9856, AUTO);
    const waiting = () => runInDurableObject(f.stub, (d: Director) => d.waitingRun(9856));
    expect(await waiting()).toBe(1);
    await comment(f, 9856, "分けないで");
    await f.settle();
    expect(await waiting()).toBeNull();
    const claim = await f.claim(9856, 2);
    expect(claim).toMatchObject({ claimed: true, job: "refine" });
    expect(await f.done(9856, 2, "blocked", claim.token ?? "")).toBe(200);
    await f.settle();
    expect(f.github.labelsOf(9856)).toContain("state:needs-answer");
    expect(await waiting()).toBe(2);
    for (let i = 0; i < 10; i++) {
      await f.advance(MIN);
      await f.settle();
    }
    expect(f.github.created).toEqual([]);
    expect(f.github.labelsOf(9856)).toContain("state:needs-answer");
  });

  const ADDED = ["state:needs-help", "next:human", "next:implement", "next:research"];
  it.each([...ADDED, "risk:severe", "type:spike"])(
    "分ける前に人が %s を付けたら、作らずに知らせ、人のラベルを外さない",
    async (added) => {
      const f = await live();
      const id = await propose(f, 9857, AUTO);
      f.github.labels.get(9857)?.add(added);
      await f.advance(HOUR);
      await f.settle();
      expect(f.github.created).toEqual([]);
      expect(f.github.labelsOf(9857)).toContain(added);
      expect(f.github.comments.get(9857)?.at(-1)).toContain(`/split ${id}`);
      expect(f.github.comments.get(9857)).toHaveLength(2);
    },
  );
});

const HEAVY = {
  ...PLAN,
  whole: { risk: "risk:severe", effort: "effort:high" },
  children: [child("api"), { ...child("store"), risk: "risk:critical" }],
};
const OUTSIDER = { login: "stranger", association: "NONE" };

const WIDE = { MERGE_MODE: "irreversible", AUTO_START_PER_DAY: "5" };
const STANDARD = { ...WIDE, MERGE_MODE: "behavior" };

const configure = (settings: object | string, repository = FAKE_REPOSITORY) =>
  env.DB.prepare(
    `INSERT INTO repositories (repository, mode, settings, updated_at) VALUES (?, 'live', ?, 0)
     ON CONFLICT (repository) DO UPDATE SET settings = excluded.settings`,
  )
    .bind(repository, typeof settings === "string" ? settings : JSON.stringify(settings))
    .run();

async function later(f: Factory): Promise<void> {
  await f.advance(HOUR);
  await f.settle();
}

describe("「レビューする対象」の段の読み方", () => {
  afterEach(() => env.DB.exec("DELETE FROM repositories"));

  it.each([
    { name: "高危険度のみ", settings: { ...WIDE, MERGE_MODE: "high-risk" } },
    { name: "不可逆のみ", settings: WIDE },
    {
      name: "支払い先の上限を確かめた前の自律型",
      settings: { ...WIDE, MERGE_MODE: "hotl", COSTS_CAPPED: "true" },
    },
  ])("$name なら、範囲の外の案も分かれる", async ({ settings }) => {
    await configure(settings);
    const f = await live();
    await propose(f, 9871, HEAVY);
    await later(f);
    expect(f.github.created).toHaveLength(2);
  });

  it.each([
    { name: "すべて", settings: { ...WIDE, MERGE_MODE: "all" } },
    { name: "振る舞いの変更", settings: STANDARD },
    { name: "支払い先の上限を確かめていない前の自律型", settings: { ...WIDE, MERGE_MODE: "hotl" } },
    { name: "選んでいない", settings: { AUTO_START_PER_DAY: "5" } },
    { name: "知らない値", settings: { ...WIDE, MERGE_MODE: "wider" } },
    { name: "1 日の上限が無い", settings: { MERGE_MODE: "irreversible" } },
    { name: "1 日の上限が 0", settings: { ...WIDE, AUTO_START_PER_DAY: "0" } },
    { name: "settings が壊れている", settings: "{" },
    { name: "台帳に行が無い", settings: null },
  ])("$name なら、範囲の外の案は認めるまで作らない", async ({ settings }) => {
    const f = await live();
    // Worker 全体に置いた値は、どのリポジトリも広げない
    f.extraVars = WIDE;
    if (settings !== null) await configure(settings);
    await propose(f, 9862, HEAVY);
    expect(f.github.comments.get(9862)?.at(-1)).toContain("### 決めてください");
    await later(f);
    expect(f.github.created).toEqual([]);
  });

  it("ほかのリポジトリだけを広げても、このリポジトリの案は認めるまで分かれない", async () => {
    await configure(WIDE, "other/repo");
    await configure(STANDARD);
    const f = await live();
    await propose(f, 9873, HEAVY);
    await later(f);
    expect(f.github.created).toEqual([]);
  });
});

describe("「レビューする対象」の段で、範囲の外も承認を待たない", () => {
  afterEach(() => env.DB.exec("DELETE FROM repositories"));

  it("範囲の外の Issue と risk:critical の子を含む案も、コメント無しで分かれ、理由と取り消し方を書く", async () => {
    await configure(WIDE);
    const f = await live();
    await propose(f, 9861, HEAVY, ["risk:severe"]);
    const text = f.github.comments.get(9861)?.at(-1);
    expect(text).toContain("設定「レビューする対象」が");
    expect(text).toContain("not planned");
    await later(f);
    expect(f.github.created).toHaveLength(2);
    expect(f.github.labelsOf(9861)).toContain("type:epic");
    expect(await rows("SELECT approved_by, auto_reason FROM issue_splits")).toEqual([
      { approved_by: "(auto)", auto_reason: "wide" },
    ]);
  });

  it.each([
    { name: "外の人の Issue", role: "read" },
    { name: "書いた人を確かめられない Issue", role: null },
    { name: "問いと一緒に届いた案", extra: { comment_id: 77 } },
    { name: "形の合わない問いの番号と一緒に届いた案", extra: { comment_id: "77" } },
    { name: "実装しない種類の Issue", added: "type:spike" },
  ])("$name は、認めるまで分かれない", async ({ role, extra, added }) => {
    await configure(WIDE);
    const f = await live();
    const token = await refining(f, 9863);
    if (role !== undefined) f.github.authors.set(9863, OUTSIDER);
    // 権限を聞けない（login が読めない）
    if (role === null) f.github.authors.set(9863, { ...OUTSIDER, login: "" });
    if (added !== undefined) f.github.labels.get(9863)?.add(added);
    expect(await f.done(9863, 1, "blocked", token, { split: HEAVY, ...extra })).toBe(200);
    await f.settle();
    expect(f.github.comments.get(9863)?.at(-1)).toContain("### 決めてください");
    await later(f);
    expect(f.github.created).toEqual([]);
  });

  it("分ける前の見立て（whole）の無い案も分かれる", async () => {
    await configure(WIDE);
    const f = await live();
    const { whole: _, ...plan } = HEAVY;
    await propose(f, 9874, plan);
    await later(f);
    expect(f.github.created).toHaveLength(2);
  });

  it("書き込みの権限を聞けた人の Issue は分かれ、外の人の Issue でも、範囲の内の案は今までどおり分かれる", async () => {
    await configure(WIDE);
    const f = await live();
    f.github.permissions.set("stranger", "write");
    f.github.authors.set(9864, OUTSIDER);
    await propose(f, 9864, HEAVY);
    await later(f);
    expect(f.github.created).toHaveLength(2);
    f.github.permissions.delete("stranger");
    f.github.authors.set(9760, OUTSIDER);
    const inside = { risk: "risk:moderate", effort: "effort:medium" };
    await propose(f, 9760, { ...PLAN, whole: inside });
    await later(f);
    expect(f.github.created).toHaveLength(4);
  });

  it("案を出した後に段を戻すと、作らずに知らせ、/split で分けられる", async () => {
    await configure(WIDE);
    const f = await live();
    const id = await propose(f, 9866, HEAVY);
    await configure(STANDARD);
    await f.advance(40_000);
    await f.settle();
    expect(f.github.created).toEqual([]);
    expect(f.github.comments.get(9866)?.at(-1)).toContain("確かめられなかった");
    await comment(f, 9866, `/split ${id}`);
    await f.settle();
    expect(f.github.created).toHaveLength(2);
  });

  it("段で待たない案でも、分ける前に人が実装しない種類を付けたら作らない", async () => {
    await configure(WIDE);
    const f = await live();
    await propose(f, 9867, HEAVY);
    f.github.labels.get(9867)?.add("type:spike");
    await later(f);
    expect(f.github.created).toEqual([]);
    expect(f.github.comments.get(9867)?.at(-1)).toContain("ラベルが変わった");
  });

  it("前からある案は、段を替えても分かれない。書き終える前に落ちた /done の呼び直しでも同じ", async () => {
    const f = await live();
    await propose(f, 9868, HEAVY);
    const token = await refining(f, 9869);
    const send = () => f.done(9869, 1, "blocked", token, { split: HEAVY });
    const failed = failOnce(f, {
      hits: (r) => r.method === "POST" && r.url.endsWith("/issues/9869/comments"),
      reached: false,
      after: () => undefined,
    });
    expect(await send()).toBe(502);
    expect(failed()).toBe(true);
    await configure(WIDE);
    expect(await send()).toBe(200);
    await f.settle();
    await later(f);
    expect(f.github.comments.get(9869)?.at(-1)).toContain("### 決めてください");
    expect(f.github.created).toEqual([]);
  });

  it("段で待たずに分けた子も、1 日の上限に数える", async () => {
    const capped = { ...WIDE, AUTO_START_PER_DAY: "1" };
    await configure(capped);
    const f = await live();
    f.extraVars = { ...capped, directorName: "main", WIP_LIMIT_REFINE_SCOPE_PER_OWNER: "9" };
    await propose(f, 9870, HEAVY);
    await later(f);
    const made = f.github.created.map((c) => c.number);
    expect(made).toHaveLength(2);
    await sweepOver(f, ...made);
    expect(made.flatMap((n) => fires(f, n))).toHaveLength(1);
  });
});

type Children = { api: number; store: number };

const PARENT = 9831;

/** PARENT を分けて、子を 1 度見直す。子の番号を返す */
async function splitUp(f: Factory, plan: object = PLAN): Promise<Children> {
  const id = await propose(f, PARENT, plan);
  await comment(f, PARENT, `/split ${id}`);
  await f.settle();
  const made = numbers(f);
  const children = { api: made.get("api") ?? 0, store: made.get("store") ?? 0 };
  if (children.api > 0) f.github.blockedBy.set(children.api, 1);
  return children;
}

describe("分けた後の子の始まり", () => {
  it.each(["false", "true"])(
    "自動で拾う設定が %s でも、認めた人の回で整えが始まる。前提のある子は、閉じてから始まる",
    async (auto) => {
      const f = await live();
      f.extraVars = { PLAN_AUTO_REFINE: auto };
      const { api, store } = await splitUp(f);
      for (const made of [api, store]) {
        expect(f.github.labelsOf(made)).toContain("next:refine");
        expect(f.github.labelsOf(made)).not.toContain("next:human");
        expect(f.github.assigneesOf(made)).toEqual(["boss"]);
        const writes = f.github.writes.filter((w) => w.path.includes(`/issues/${made}/`));
        const tails = writes.map((w) => decodeURIComponent(w.path.split(`/${made}/`)[1] ?? ""));
        expect(tails.slice(-3)).toEqual(["assignees", "labels", "labels/next:human"]);
      }
      await sweepOver(f, api, store);
      expect([fires(f, store).length, fires(f, api).length]).toEqual([1, 0]);
      expect(await f.claim(store, 1)).toMatchObject({ claimed: true, job: "refine" });
      expect((await f.stub.issueOwners(store)).runOwner).toBe("boss");

      f.github.close(store);
      f.github.blockedBy.set(api, 0);
      await sweepOver(f, api, store);
      expect(fires(f, api)).toHaveLength(1);
    },
  );

  it.each(["false", "true"])(
    "自動で拾う設定が %s でも、1 日の上限に数え、届いたら残りの子は日が替わってから始まる",
    async (auto) => {
      const f = await live();
      const limits = { PLAN_AUTO_PICK_PER_DAY: "1", WIP_LIMIT_REFINE_SCOPE_PER_OWNER: "9" };
      f.extraVars = { PLAN_AUTO_REFINE: auto, ...limits };
      const children = [child("api"), child("store")];
      const made = Object.values(await splitUp(f, { ...PLAN, children }));
      f.github.blockedBy.clear();
      await sweepOver(f, ...made);
      expect(made.flatMap((n) => fires(f, n))).toHaveLength(1);
      const midnight = nextAutoPickDayAt(f.now);
      await f.advanceTo(midnight - MIN);
      const held = made.find((n) => fires(f, n).length === 0) ?? 0;
      expect(await f.planOf(held)).toMatchObject({ phase: "refine-wait", turn: "waiting" });
      await f.advanceTo(midnight + MIN);
      await f.settle();
      expect(fires(f, held)).toHaveLength(1);
    },
  );

  it("見立てが自動の範囲より重い子は、整えの後に人の番で止まる", async () => {
    const f = await live();
    const { store } = await splitUp(f);
    await sweepOver(f, store);
    const { token = "" } = await f.claim(store, 1);
    await f.settle();
    const heavy = { risk: "risk:severe", effort: "effort:medium", priority: "priority:p2" };
    expect(await f.done(store, 1, "refined", token, heavy)).toBe(200);
    await f.settle();
    await sweepOver(f, store);
    expect(f.github.labelsOf(store)).toContain("next:human");
    expect(f.github.labelsOf(store)).not.toContain("next:implement");
    expect(fires(f, store)).toHaveLength(1);
  });

  it.each(["false", "true"])(
    "自動で拾う設定が %s でも、残りの仕事にした元の Issue は、兄弟が閉じたら続きが始まる",
    async (auto) => {
      const f = await live();
      f.extraVars = { PLAN_AUTO_REFINE: auto };
      f.github.labels.set(9800, new Set(["type:epic"]));
      f.github.parents.set(PARENT, 9800);
      f.github.issueAssignees.set(PARENT, ["boss"]);
      const { store } = await splitUp(f, REST_PLAN);
      f.github.blockedBy.set(PARENT, 1);
      await sweepOver(f, PARENT);
      expect(fires(f, PARENT)).toHaveLength(1);
      f.github.close(store);
      f.github.blockedBy.set(PARENT, 0);
      await sweepOver(f, PARENT);
      expect(fires(f, PARENT)).toHaveLength(2);
      expect(await f.claim(PARENT, 2)).toMatchObject({ claimed: true, job: "refine" });
    },
  );

  it("自動で分けたか、認めた人を担当者にできなければ、元の Issue の担当者を入れる", async () => {
    const whole = { risk: "risk:moderate", effort: "effort:medium" };
    for (const plan of [PLAN, { ...PLAN, whole }]) {
      await clearRecords();
      const f = await live();
      f.github.unassignable.add("boss");
      f.github.issueAssignees.set(PARENT, ["helper[bot]", "dev-p"]);
      const { store } = await splitUp(f, plan);
      expect(f.github.assigneesOf(store)).toEqual(["dev-p"]);
      expect((await f.stub.issueOwners(store)).placed).toMatchObject([{ login: "dev-p" }]);
    }
  });

  it("だれも担当者にできなくても、分割は終わる", async () => {
    const f = await live();
    for (const name of ["boss", "dev-p"]) f.github.unassignable.add(name);
    f.github.issueAssignees.set(PARENT, ["dev-p"]);
    f.github.authors.set(PARENT, { login: "helper[bot]", association: "NONE" });
    const { api, store } = await splitUp(f);
    for (const made of [api, store]) {
      expect(f.github.assigneesOf(made)).toEqual([]);
      expect(f.github.labelsOf(made)).toContain("next:refine");
    }
    expect(f.github.labelsOf(PARENT)).toContain("type:epic");
  });
});

describe("子を始める途中の失敗", () => {
  it("止める印を外した答えだけを失ったら、受け直しで、外れた合図も人が替えた担当者も戻さない", async () => {
    const f = await live();
    const id = await propose(f, PARENT);
    const failed = failOnce(f, {
      hits: (r) =>
        r.method === "DELETE" && r.url.includes(`/${f.github.created[0]?.number}/labels/`),
      reached: true,
      // 受け直す前に、子の整えが始まって合図が外れ、人が担当者を替えた
      after: () => {
        const made = f.github.created[0]?.number ?? 0;
        f.github.removeLabel(made, "next:refine");
        f.github.issueAssignees.set(made, ["dev-b"]);
      },
    });
    await comment(f, PARENT, `/split ${id}`);
    await f.settle();
    await f.advance(HOUR);
    await f.settle();
    const { store = 0, api = 0 } = Object.fromEntries(numbers(f));
    expect(failed()).toBe(true);
    expect(f.github.labelsOf(store)).toEqual(["effort:medium", "priority:p2", "risk:moderate"]);
    expect(f.github.assigneesOf(store)).toEqual(["dev-b"]);
    expect(f.github.labelsOf(api)).toContain("next:refine");
    expect(f.github.labelsOf(PARENT)).toEqual(["priority:p2", "type:epic"]);
  });

  it("担当者の書き込みを GitHub が受けなくても、合図を付けて分割は終わる", async () => {
    const f = await live();
    const id = await propose(f, PARENT);
    const real = f.github.fetch;
    f.github.fetch = (input, init) =>
      new Request(input, init).url.endsWith("/assignees")
        ? Promise.resolve(Response.json({ message: "Forbidden" }, { status: 403 }))
        : real(input, init);
    await comment(f, PARENT, `/split ${id}`);
    await f.settle();
    const store = numbers(f).get("store") ?? 0;
    expect(f.github.assigneesOf(store)).toEqual([]);
    expect(f.github.labelsOf(store)).toContain("next:refine");
    expect(f.github.labelsOf(PARENT)).toEqual(["priority:p2", "type:epic"]);
  });

  it("途中で止まった後に別の人が認めても、子の担当者は先に認めた人にする", async () => {
    const f = await live();
    f.github.permissions.set("second", "admin");
    const id = await propose(f, PARENT);
    const real = f.github.fetch;
    let down = true;
    f.github.fetch = (input, init) =>
      down && new Request(input, init).url.endsWith("/sub_issues")
        ? Promise.resolve(new Response(null, { status: 502 }))
        : real(input, init);
    await comment(f, PARENT, `/split ${id}`);
    for (let i = 0; i < GITHUB_SYNC_MAX_ATTEMPTS; i++) {
      await f.advance(HOUR);
      await f.settle();
    }
    down = false;
    await comment(f, PARENT, `/split ${id}`, "second");
    await f.settle();
    const made = [...numbers(f).values()];
    expect(made).toHaveLength(2);
    for (const issue of made) expect(f.github.assigneesOf(issue)).toEqual(["boss"]);
  });

  it("止める印を外す前の失敗では、人が替えた担当者を残して続ける", async () => {
    const f = await live();
    const id = await propose(f, PARENT);
    const failed = failOnce(f, {
      hits: (r) => r.method === "POST" && r.url.endsWith(`/${f.github.created[0]?.number}/labels`),
      reached: false,
      after: () => f.github.issueAssignees.set(f.github.created[0]?.number ?? 0, ["dev-b"]),
    });
    await comment(f, PARENT, `/split ${id}`);
    await f.settle();
    await f.advance(HOUR);
    await f.settle();
    const store = numbers(f).get("store") ?? 0;
    expect(failed()).toBe(true);
    expect(f.github.assigneesOf(store)).toEqual(["dev-b"]);
    expect(f.github.labelsOf(store)).toContain("next:refine");
  });
});

describe("途中の失敗", () => {
  /** 認めた後の書き込みのうち、n 番めを、GitHub が行った後に答えを失わせる */
  function loseAnswer(f: Factory, n: number): void {
    const real = f.github.fetch;
    let writes = 0;
    f.github.fetch = async (input, init) => {
      const answer = await real(input, init);
      const { method, url } = new Request(input, init);
      if (method === "GET" || url.includes("graphql")) return answer;
      writes++;
      return writes === n ? new Response(null, { status: 502 }) : answer;
    };
  }

  it("どの書き込みの答えを失っても、受け直しで続きから作り、子も結びも重ならない", async () => {
    for (let n = 1; n <= 13; n++) {
      await clearRecords();
      const f = await live();
      const id = await propose(f, 9820);
      loseAnswer(f, n);
      await comment(f, 9820, `/split ${id}`);
      await f.settle();
      await f.advance(HOUR);
      await f.settle();
      const made = numbers(f);
      const store = made.get("store") ?? 0;
      expect(f.github.created, `${n} 番め`).toHaveLength(2);
      expect(f.github.dependencies.get(made.get("api") ?? 0), `${n} 番め`).toEqual([store]);
      expect(f.github.parents.get(store), `${n} 番め`).toBe(9820);
      expect(f.github.labelsOf(9820), `${n} 番め`).toEqual(["priority:p2", "type:epic"]);
    }
  });

  it("印を写した他人の Issue は、子と取り違えない", async () => {
    const f = await live();
    const id = await propose(f, 9821);
    f.github.labels.set(9899, new Set());
    f.github.bodies.set(
      9899,
      `<!-- routines-metrics:split-child issue=9821 plan=${id} key=store -->`,
    );
    f.github.authors.set(9899, { login: "stranger", association: "NONE" });
    loseAnswer(f, 1);
    await comment(f, 9821, `/split ${id}`);
    await f.settle();
    await f.advance(HOUR);
    await f.settle();
    expect(f.github.parents.has(9899)).toBe(false);
    expect(f.github.created).toHaveLength(2);
  });

  it("親の答えを読めなければ、作らずに知らせる", async () => {
    const f = await live();
    const id = await propose(f, 9823);
    const real = f.github.fetch;
    f.github.fetch = (input, init) =>
      new Request(input, init).url.endsWith("/issues/9823/parent")
        ? Promise.resolve(Response.json({}))
        : real(input, init);
    await comment(f, 9823, `/split ${id}`);
    await f.settle();
    expect(f.github.created).toEqual([]);
    expect(f.github.comments.get(9823)?.at(-1)).toContain("途中で失敗しました");
  });

  it("あきらめたら知らせ、同じコメントで続きから作る", async () => {
    const f = await live();
    const id = await propose(f, 9822);
    const real = f.github.fetch;
    let down = true;
    f.github.fetch = (input, init) => {
      const { method, url } = new Request(input, init);
      return down && method === "POST" && url.endsWith("/sub_issues")
        ? Promise.resolve(new Response(null, { status: 502 }))
        : real(input, init);
    };
    await comment(f, 9822, `/split ${id}`);
    for (let i = 0; i < GITHUB_SYNC_MAX_ATTEMPTS; i++) {
      await f.advance(HOUR);
      await f.settle();
    }
    expect(f.github.comments.get(9822)?.at(-1)).toContain("続きから");
    expect(f.github.created).toHaveLength(1);
    expect(f.github.labelsOf(9822)).toContain("state:needs-answer");
    down = false;
    await comment(f, 9822, `/split ${id}`);
    await f.settle();
    expect(f.github.created).toHaveLength(2);
    expect(f.github.labelsOf(9822)).toContain("type:epic");
    expect(
      await rows<{ child_id: number; child: number }>(
        "SELECT child, child_id FROM issue_split_children WHERE issue = ?",
        9822,
      ),
    ).toEqual(
      f.github.created.map((c) => ({ child: c.number, child_id: FAKE_ID_BASE + c.number })),
    );
  });
});

describe("分割で作った子が見送りか重複で閉じたとき", () => {
  it.each([
    {
      name: "元の Issue を Epic にした",
      issue: 9841,
      epic: 9841,
      plan: PLAN,
      reason: "not_planned",
    },
    {
      name: "もとからの Epic に兄弟を足した",
      issue: 9843,
      epic: 9842,
      plan: REST_PLAN,
      reason: "duplicate",
    },
  ])("$name なら、親を閉じずに、どの子かを挙げて聞く", async ({ issue, epic, plan, reason }) => {
    const f = await live();
    if (epic !== issue) {
      f.github.labels.set(epic, new Set(["type:epic"]));
      f.github.parents.set(issue, epic);
    }
    const id = await propose(f, issue, plan);
    await comment(f, issue, `/split ${id}`);
    await f.settle();
    const store = numbers(f).get("store") ?? 0;
    f.github.bodies.set(epic, "本文");
    f.github.closeInfo.set(store, { reason, at: f.now });
    const children = [...f.github.parents].filter(([, p]) => p === epic).map(([c]) => c);
    for (const n of children) f.github.close(n);
    await f.webhook({
      event: "issues",
      payload: {
        action: "closed",
        issue: { number: store, state: "closed", labels: [] },
        sender: { login: "boss" },
      },
    });
    await f.settle();
    expect(f.github.comments.get(epic)?.at(-1)).toContain(`#${store} は見送りか重複`);
    expect(f.github.closed.has(epic)).toBe(false);
  });
});
