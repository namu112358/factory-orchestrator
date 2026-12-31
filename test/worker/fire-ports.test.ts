/**
 * 人ごとの起動の口に控えを登録し、先頭の口で起動できないときに次の口で起動する。
 * 受け口からオーケストレーター・起動の受け手・/claim まで端から端まで流す。外は偽の /fire（口ごとに分ける）と偽の GitHub だけ。
 * ログイン名・URL・トークンはすべて作り物。
 */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MAX_FIRE_FAILURES } from "../../src/dispatch/core/dispatch.ts";
import { OWNER_PORT_ORDERS } from "../../src/dispatch/core/owner-port-orders.ts";
import { candidatePorts, portOf, STORED_PORTS } from "../../src/dispatch/core/ports.ts";
import { FIRE_LEASE_MS } from "../../src/dispatch/fire-store.ts";
import { portBookOf, portVarsOf } from "../../src/dispatch/ports.ts";
import { withStoredPorts } from "../../src/dispatch/stored-ports.ts";
import { scopeFor } from "../../src/repository/scope.ts";
import { handleState } from "../../src/telemetry/state.ts";
import { Factory } from "./support/factory.ts";
import { FakeFire } from "./support/fake-fire.ts";
import { clearRecords, count, rows } from "./support/records.ts";
import { newKey, register, STORED_TOKEN, STORED_URL } from "./support/stored-port.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

const URL_1 = "https://fire-1.invalid/v1/claude_code/routines/trig_1/fire";
const URL_2 = "https://fire-2.invalid/v1/claude_code/routines/trig_2/fire";
const URL_3 = "https://fire-3.invalid/v1/claude_code/routines/trig_3/fire";
const URL_X = "https://fire-x.invalid/v1/claude_code/routines/trig_x/fire";
/** 既定の口（vitest.config.ts の ROUTINE_FIRE_URL。テストだけの値） */
const URL_DEFAULT = "https://fire.invalid/v1/claude_code/routines/trig_test/fire";

/** dev-a の口の並び（人ごとの秘密の値 ROUTINE_FIRE_PORTS_DEV_A の形） */
const THREE = {
  ROUTINE_FIRE_PORTS_DEV_A: JSON.stringify([
    { url: URL_1, token: "test-token-1" },
    { url: URL_2, token: "test-token-2" },
    { url: URL_3, token: "test-token-3" },
  ]),
};

const iso = (t: number) => new Date(t).toISOString();

const labeled = (
  issue: number,
  label: string,
  at: number,
  sender: string,
  others: string[] = [],
) => ({
  event: "issues",
  payload: {
    action: "labeled",
    issue: {
      number: issue,
      updated_at: iso(at),
      labels: [label, ...others].map((name) => ({ name })),
      user: { login: sender },
    },
    label: { name: label },
    sender: { login: sender },
  },
});

/**
 * sender が next:implement を付ける（着手の合図）。偽の GitHub のラベルも変える
 * （オーケストレーターは今の姿を読んで決める。Webhook は見直しの合図と、回の持ち主の材料）
 */
async function start(f: Factory, issue: number, sender: string) {
  const at = f.now;
  f.github.addLabel(issue, "next:implement");
  f.github.issueAssignees.set(issue, [sender]);
  await f.webhook(labeled(issue, "next:implement", at, sender));
}

/** 口ごとの偽の /fire を置く */
function ports(f: Factory, ...fires: [url: string, fire: FakeFire][]) {
  for (const [url, fire] of fires) f.fireByUrl.set(url, fire);
}

/** 起動の試みの記録（呼んだ口と結果。呼んだ順） */
const attempts = (issue: number) =>
  rows(
    `SELECT port, result, http_status FROM routine_fire_attempts
     WHERE issue = ${issue} AND result IS NOT NULL ORDER BY called_at, rowid`,
  );

describe("env から人ごとの口の値を読む", () => {
  it("ROUTINE_FIRE_PORTS_ で始まる値は env に並び、全部読める（秘密の値も同じ text の結び付き）", () => {
    // vitest.config.ts の ROUTINE_FIRE_PORTS_ENV_PROBE。手元の秘密の値（.dev.vars の secret_text）も、テストの台では
    // これと同じ text の結び付きとして渡る（docs/design/routines.md の「確かめたこと」）
    expect(Object.keys(env)).toContain("ROUTINE_FIRE_PORTS_ENV_PROBE");
    expect(portVarsOf(env).people).toContainEqual([
      "ENV_PROBE",
      JSON.stringify([{ url: "https://probe.invalid/fire", token: "test-probe-token" }]),
    ]);
    expect(portBookOf(env).people.get("env-probe")?.shared).toEqual([
      { index: 0, port: { url: "https://probe.invalid/fire", token: "test-probe-token" } },
    ]);
  });
});

describe("台帳のリポジトリの口", () => {
  afterEach(async () => {
    await env.DB.exec("DELETE FROM repositories");
  });

  it("台帳のリポジトリの環境変数では、そのリポジトリを書いた口だけを読む（環境変数のリポジトリは今までどおり）", async () => {
    await env.DB.prepare(
      "INSERT INTO repositories (repository, mode, settings, updated_at) VALUES ('owner/two', 'live', '{}', 0)",
    ).run();
    const worker = {
      ...env,
      ROUTINE_FIRE_PORTS_DEV_A: JSON.stringify([
        { url: URL_1, token: "test-token-1" },
        { url: URL_2, token: "test-token-2", repository: "owner/two" },
      ]),
    };
    const scoped = await scopeFor(worker, "owner/two");
    expect(scoped).not.toBeNull();
    const there = portBookOf(scoped ?? {});
    expect(candidatePorts("dev-a", "implement", there)).toEqual(["login:dev-a#2"]);
    expect(portOf("login:dev-a#2", there)?.url).toBe(URL_2);
    expect(candidatePorts(null, "implement", there), "ROUTINE_FIRE_URL は使わない").toEqual([]);
    const here = portBookOf(worker);
    expect(candidatePorts("dev-a", "implement", here)).toEqual(["login:dev-a"]);
    expect(candidatePorts(null, "implement", here)).toEqual(["default"]);
  });
});

describe("D1 に登録した口で起動する", () => {
  afterEach(async () => {
    await env.DB.exec("DELETE FROM fire_ports");
  });

  const place = {
    account: "test-owner",
    login: "dev-a",
    repository: "test-owner/test-repo",
    kind: "",
    slot: 0,
  } as const;

  /**
   * 試験の台のオーケストレーターは、台帳を読まずに渡した値で動くので、本番で重ねるのと同じ形（src/director/scope.ts）を渡す。
   * オーケストレーターが重ねることは scope.test.ts、受け手が重ねることは dispatch.test.ts が確かめる
   */
  const overlaid = async (vars: Record<string, string>) => {
    const read = (await withStoredPorts({ ...env, ...vars })) as unknown as Record<string, string>;
    return { ...vars, [STORED_PORTS]: read[STORED_PORTS] ?? "" };
  };

  it("オーケストレーターは登録した口を選び、受け手はその URL とトークンで /fire を呼ぶ。/state にトークンは出ない", async () => {
    const key = await newKey();
    await register(key.publicJwk, place);
    const f = await Factory.create("live");
    // 環境の値の口もある人。登録した口が勝つ
    f.extraVars = await overlaid({ ...THREE, FIRE_PORTS_PRIVATE_KEY: key.privateJwk });
    const [stored, fromEnv, fallback] = [
      new FakeFire("ok", { expectedToken: STORED_TOKEN }),
      new FakeFire(),
      new FakeFire(),
    ];
    ports(f, [STORED_URL, stored], [URL_1, fromEnv], [URL_DEFAULT, fallback]);
    await start(f, 85501, "dev-a");
    await f.settle();
    expect([stored.calls.length, fromEnv.calls.length, fallback.calls.length]).toEqual([1, 0, 0]);
    expect(await attempts(85501)).toEqual([
      { port: "login:dev-a", result: "fired", http_status: 200 },
    ]);
    const state = await handleState(
      new Request("https://worker.example/state", {
        headers: { authorization: `Bearer ${env.STATE_READ_KEY}` },
      }),
      f.workerEnv(),
    );
    const text = await state.text();
    expect(text).toContain("login:dev-a");
    expect(text).not.toContain(STORED_TOKEN);
    expect(text).not.toContain(STORED_URL);
  });

  it.each([
    ["429", new FakeFire("rate-limited", { retryAfterSeconds: 600 }), "rate-limited", 1],
    ["断り（401）", new FakeFire("ok", { expectedToken: "another-token" }), "fatal", 1],
    ["5xx", new FakeFire("server-error"), "error", MAX_FIRE_FAILURES],
  ])(
    "仕事を指定した口が %s で使えなければ、次の口に移るのと同じ条件で、フォールバック（種類を分けない口）で起動する",
    async (_, named, result, calls) => {
      const key = await newKey();
      await register(
        key.publicJwk,
        { ...place, kind: "implement" },
        { url: URL_1, token: "test-token-1" },
      );
      await register(key.publicJwk, place);
      const f = await Factory.create("live");
      f.extraVars = await overlaid({ FIRE_PORTS_PRIVATE_KEY: key.privateJwk });
      const fallback = new FakeFire("ok", { expectedToken: STORED_TOKEN });
      ports(f, [URL_1, named], [STORED_URL, fallback]);
      await start(f, 85511, "dev-a");
      for (let i = 0; i < 20 && fallback.calls.length === 0; i++) {
        await f.settle();
        await f.advance(5 * 60_000);
      }
      const last = { port: "login:dev-a", result: "fired", http_status: 200 };
      expect([named.calls.length, fallback.calls.length]).toEqual([calls, 1]);
      const all = await attempts(85511);
      expect(all.at(-1)).toEqual(last);
      expect(all.slice(0, -1)).toEqual(
        Array.from({ length: calls }, () =>
          expect.objectContaining({ port: "login:dev-a/implement", result }),
        ),
      );
    },
  );

  it("登録した口を開けない人（鍵を替えた）は、既定の口で起動せず、人の番にする", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const [before, after] = [await newKey(), await newKey()];
    await register(before.publicJwk, place);
    const f = await Factory.create("live");
    f.extraVars = await overlaid({ FIRE_PORTS_PRIVATE_KEY: after.privateJwk });
    const [stored, fallback] = [new FakeFire(), new FakeFire()];
    ports(f, [STORED_URL, stored], [URL_DEFAULT, fallback]);
    await start(f, 85502, "dev-a");
    await f.settle();
    expect([stored.calls.length, fallback.calls.length]).toEqual([0, 0]);
    expect(await f.planOf(85502)).toMatchObject({ turn: "human" });
  });
});

describe("次の口に移る", () => {
  it("1 つめが 429 を返したら、待たずに 2 つめで起動する。D1 に何番めの口かを残す", async () => {
    const f = await Factory.create("live");
    f.extraVars = { ...THREE };
    const [p1, p2, p3] = [
      new FakeFire("rate-limited", { retryAfterSeconds: 600 }),
      new FakeFire(),
      new FakeFire(),
    ];
    ports(f, [URL_1, p1], [URL_2, p2], [URL_3, p3]);
    await start(f, 12801, "dev-a");
    await f.settle();
    expect([p1.calls.length, p2.calls.length, p3.calls.length]).toEqual([1, 1, 0]);
    expect(p2.calls[0]?.authorization).toBe("Bearer test-token-2");
    expect(await attempts(12801)).toEqual([
      { port: "login:dev-a", result: "rate-limited", http_status: 429 },
      { port: "login:dev-a#2", result: "fired", http_status: 200 },
    ]);
    expect(await f.planOf(12801)).toMatchObject({ turn: "ai", run: 1 });

    // 1 つめの 429 の覚えが切れるまで、同じ人の次の依頼も 1 つめを呼ばずに 2 つめで起動する
    await start(f, 12802, "dev-a");
    await f.settle();
    expect([p1.calls.length, p2.calls.length]).toEqual([1, 2]);
    expect(await attempts(12802)).toEqual([
      { port: "login:dev-a#2", result: "fired", http_status: 200 },
    ]);
  });

  it("やり直しても無駄な答え（404・401）は、その口を 1 回で使い切り、2 つめ・3 つめに移る", async () => {
    const f = await Factory.create("live");
    f.extraVars = { ...THREE };
    const p1 = new FakeFire("not-found");
    const p2 = new FakeFire("ok", { expectedToken: "some-other-token" });
    const p3 = new FakeFire();
    ports(f, [URL_1, p1], [URL_2, p2], [URL_3, p3]);
    await start(f, 12811, "dev-a");
    await f.settle();
    expect([p1.calls.length, p2.calls.length, p3.calls.length]).toEqual([1, 1, 1]);
    expect(await attempts(12811)).toEqual([
      { port: "login:dev-a", result: "fatal", http_status: 404 },
      { port: "login:dev-a#2", result: "fatal", http_status: 401 },
      { port: "login:dev-a#3", result: "fired", http_status: 200 },
    ]);
    expect(await f.planOf(12811)).toMatchObject({ turn: "ai", run: 1 });
  });

  it("5xx・通信の失敗は、同じ口で MAX_FIRE_FAILURES 回続いてから 2 つめに移る", async () => {
    const f = await Factory.create("live");
    f.extraVars = { ...THREE };
    const [p1, p2] = [new FakeFire("server-error"), new FakeFire()];
    ports(f, [URL_1, p1], [URL_2, p2]);
    await start(f, 12821, "dev-a");
    for (let i = 0; i < 20 && p2.calls.length === 0; i++) {
      await f.settle();
      await f.advance(5 * 60_000);
    }
    expect(p1.calls).toHaveLength(MAX_FIRE_FAILURES);
    expect(p2.calls).toHaveLength(1);
    const results = await attempts(12821);
    expect(results.slice(0, MAX_FIRE_FAILURES)).toEqual(
      Array.from({ length: MAX_FIRE_FAILURES }, () => ({
        port: "login:dev-a",
        result: "error",
        http_status: 503,
      })),
    );
    expect(results.slice(MAX_FIRE_FAILURES)).toEqual([
      { port: "login:dev-a#2", result: "fired", http_status: 200 },
    ]);
    expect(await f.planOf(12821)).toMatchObject({ turn: "ai", run: 1 });
  });

  it("5xx の後で実は 1 つめでも起動していて、セッションが 2 つできても、回を取れるのは 1 つだけ（取れなかったほうが降りる）", async () => {
    const f = await Factory.create("live");
    f.extraVars = { ...THREE };
    const [p1, p2] = [new FakeFire("started-server-error"), new FakeFire()];
    ports(f, [URL_1, p1], [URL_2, p2]);
    await start(f, 12831, "dev-a");
    for (let i = 0; i < 20 && p2.calls.length === 0; i++) {
      await f.settle();
      await f.advance(5 * 60_000);
    }
    // 1 つめのアカウントでも、2 つめのアカウントでも、同じ回のセッションが起動している
    expect(p1.fired).toBe(MAX_FIRE_FAILURES);
    expect(p2.fired).toBe(1);
    const late = await f.claim(12831, 1, "session-from-port-1");
    const second = await f.claim(12831, 1, "session-from-port-2");
    expect(late.claimed).toBe(true);
    expect(second.claimed).toBe(false);
    expect(
      await rows(
        "SELECT claimed, session_id FROM routine_claims WHERE issue = 12831 ORDER BY received_at, claimed DESC",
      ),
    ).toEqual([
      { claimed: 1, session_id: "session-from-port-1" },
      { claimed: 0, session_id: "session-from-port-2" },
    ]);
  });

  it("どの口も 429 なら、いちばん早く空く時刻まで待ち、空いた口で起動する（期限切れの出し直しにしない）", async () => {
    const f = await Factory.create("live");
    f.extraVars = { ...THREE };
    const p1 = new FakeFire("rate-limited", { retryAfterSeconds: 900 });
    const p2 = new FakeFire("rate-limited", { retryAfterSeconds: 120 });
    const p3 = new FakeFire("rate-limited", { retryAfterSeconds: 600 });
    ports(f, [URL_1, p1], [URL_2, p2], [URL_3, p3]);
    await start(f, 12841, "dev-a");
    await f.settle();
    expect([p1.calls.length, p2.calls.length, p3.calls.length]).toEqual([1, 1, 1]);
    for (const p of [p1, p2, p3]) p.mode = "ok";

    // 2 つめが空く（120 秒）前は、どの口も呼ばない
    await f.advance(110_000);
    await f.pump();
    expect([p1.calls.length, p2.calls.length, p3.calls.length]).toEqual([1, 1, 1]);
    // 空いたら、2 つめで起動する（1 つめ・3 つめはまだ待っている）
    await f.advance(15_000);
    await f.pump();
    expect([p1.calls.length, p2.calls.length, p3.calls.length]).toEqual([1, 2, 1]);
    expect((await attempts(12841)).at(-1)).toEqual({
      port: "login:dev-a#2",
      result: "fired",
      http_status: 200,
    });
    expect(await f.planOf(12841)).toMatchObject({ turn: "ai", run: 1 });
  });

  it("人の口がどれも使えなければ、既定の口には移らずに人待ち（起動の失敗。state:needs-help）にする", async () => {
    const f = await Factory.create("live");
    f.extraVars = { ...THREE };
    const [p1, p2, p3] = [
      new FakeFire("not-found"),
      new FakeFire("not-found"),
      new FakeFire("not-found"),
    ];
    ports(f, [URL_1, p1], [URL_2, p2], [URL_3, p3]);
    await start(f, 12851, "dev-a");
    await f.settle();
    expect([p1.calls.length, p2.calls.length, p3.calls.length]).toEqual([1, 1, 1]);
    expect(f.fire.calls).toHaveLength(0);
    expect(await f.planOf(12851)).toMatchObject({ phase: "human-wait", wait: "fire-failed" });
    expect(f.github.labelsOf(12851)).toContain("state:needs-help");
    expect(
      await count(
        "SELECT COUNT(*) AS n FROM runs WHERE issue = 12851 AND end_kind = 'fire-failed'",
      ),
    ).toBe(1);
  });

  it("上限（FIRE_PORTS_PER_OWNER）を超えた口は使わない", async () => {
    const f = await Factory.create("live");
    f.extraVars = { ...THREE, FIRE_PORTS_PER_OWNER: "2" };
    const [p1, p2, p3] = [new FakeFire("not-found"), new FakeFire("not-found"), new FakeFire()];
    ports(f, [URL_1, p1], [URL_2, p2], [URL_3, p3]);
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await start(f, 12861, "dev-a");
      await f.settle();
      expect(p3.calls).toHaveLength(0);
      expect(await f.planOf(12861)).toMatchObject({ phase: "human-wait", wait: "fire-failed" });
      const lines = logged.mock.calls.map((c) => String(c[0]));
      expect(lines.filter((l) => l.startsWith("起動の口の設定"))).toContainEqual(
        expect.stringMatching(/3 番めの口は、上限（2）を超えるので使いません$/u),
      );
      for (const l of lines) expect(l).not.toMatch(/dev-a|DEV_A|test-token|fire-3/u);
    } finally {
      logged.mockRestore();
    }
  });

  it("登録の無い人は既定の口の並び（ROUTINE_FIRE_URL の後に ROUTINE_FIRE_PORTS_DEFAULT）で起動する", async () => {
    const f = await Factory.create("live");
    f.extraVars = {
      ...THREE,
      ROUTINE_FIRE_PORTS_DEFAULT: JSON.stringify([{ url: URL_X, token: "test-token-x" }]),
    };
    f.fire.mode = "rate-limited";
    const px = new FakeFire();
    ports(f, [URL_X, px]);
    await start(f, 12871, "dev-c");
    await f.settle();
    expect(f.fire.calls.map((c) => c.url)).toEqual([URL_DEFAULT]);
    expect(px.calls.map((c) => c.authorization)).toEqual(["Bearer test-token-x"]);
    expect(await attempts(12871)).toEqual([
      { port: "default", result: "rate-limited", http_status: 429 },
      { port: "default#2", result: "fired", http_status: 200 },
    ]);
  });

  it("形の合わない口は飛ばし、口の名前の番号は値の中の位置から作る", async () => {
    const f = await Factory.create("live");
    f.extraVars = {
      ROUTINE_FIRE_PORTS_DEV_A: JSON.stringify([
        { url: URL_1, token: "" },
        { url: URL_2, token: "test-token-2" },
      ]),
    };
    const [p1, p2] = [new FakeFire(), new FakeFire()];
    ports(f, [URL_1, p1], [URL_2, p2]);
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await start(f, 12881, "dev-a");
      await f.settle();
    } finally {
      logged.mockRestore();
    }
    expect(p1.calls).toHaveLength(0);
    expect(await attempts(12881)).toEqual([
      { port: "login:dev-a#2", result: "fired", http_status: 200 },
    ]);
  });
});

describe("値はあるのに使える口が無い人", () => {
  it("既定の口では起動せず、起動せずに人待ちにする（no-routine）。ほかの人は響かない", async () => {
    const f = await Factory.create("live");
    f.extraVars = {
      ...THREE,
      ROUTINE_FIRE_PORTS_DEV_B: JSON.stringify([{ url: "http://plain.invalid/fire", token: "t" }]),
    };
    const p1 = new FakeFire();
    ports(f, [URL_1, p1]);
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await start(f, 12891, "dev-b");
      await start(f, 12892, "dev-a");
      await f.settle();
    } finally {
      logged.mockRestore();
    }
    expect(f.fire.calls).toHaveLength(0);
    expect(p1.calls).toHaveLength(1);
    expect(await f.planOf(12891)).toMatchObject({ phase: "human-wait", wait: "fire-failed" });
    expect(f.github.labelsOf(12891)).toContain("state:needs-help");
    expect(
      await rows("SELECT result, port, detail FROM routine_fire_attempts WHERE issue = 12891"),
    ).toEqual([{ result: "fatal", port: null, detail: "no-routine" }]);
  });
});

describe("口ごとの失敗の後始末", () => {
  it("5xx で遅らせている間にその回を待たなくなったら（回が取られた）、口ごとの失敗を消し、次の口も呼ばない", async () => {
    const f = await Factory.create("live");
    f.extraVars = { ...THREE };
    const [p1, p2] = [new FakeFire("started-server-error"), new FakeFire()];
    ports(f, [URL_1, p1], [URL_2, p2]);
    const tries = () =>
      runInDurableObject(
        f.stub,
        (_instance, state) =>
          state.storage.sql
            .exec<{ n: number }>("SELECT COUNT(*) AS n FROM fire_port_tries WHERE issue = 12901")
            .one().n,
      );
    await start(f, 12901, "dev-a");
    await f.settle();
    expect(await tries()).toBe(1);
    // 1 つめで実は起動していたセッションが、回を取る
    expect((await f.claim(12901, 1, "session-from-port-1")).claimed).toBe(true);
    await f.advance(5 * 60_000);
    await f.pump();
    expect(await tries()).toBe(0);
    expect(p1.calls).toHaveLength(1);
    expect(p2.calls).toHaveLength(0);
  });
});

describe("GET /state の上限（429）の待ち（Issue #201）", () => {
  type FireWait = { until: number; port: string | null } | null;
  type StateBody = {
    plan: { issue: number; run: number | null; fireWait: FireWait }[];
    ports: { port: string; limitedUntil: number }[];
  };

  /** GET /state の答え（本文の文字列と、読んだ値） */
  async function state(f: Factory): Promise<{ text: string; body: StateBody }> {
    const response = await handleState(
      new Request("https://worker.example/state", {
        headers: { authorization: `Bearer ${env.STATE_READ_KEY}` },
      }),
      f.workerEnv(),
    );
    expect(response.status).toBe(200);
    const text = await response.text();
    return { text, body: JSON.parse(text) as StateBody };
  }

  const fireWaitOf = (body: StateBody, issue: number) =>
    body.plan.find((row) => row.issue === issue)?.fireWait;

  /** オーケストレーターの SQLite の行（口の待ちと、起動の依頼の借りの終わり） */
  const director = (f: Factory) =>
    runInDurableObject(f.stub, (_instance, s) => ({
      ports: s.storage.sql
        .exec<{ port: string; limited_until: number }>(
          "SELECT port, limited_until FROM fire_ports ORDER BY port",
        )
        .toArray(),
      fires: s.storage.sql
        .exec<{ issue: number; lease_until: number | null }>(
          "SELECT issue, lease_until FROM fires WHERE status = 'pending' ORDER BY issue",
        )
        .toArray(),
    }));

  /** 口の URL・トークン・起動の ID が答えに無い */
  const expectNoSecrets = (text: string) => {
    for (const secret of [
      URL_DEFAULT,
      URL_1,
      URL_2,
      URL_3,
      "fire.invalid",
      "fire-1.invalid",
      "trig_",
      "test-token",
      "Bearer",
    ]) {
      expect(text, `答えに ${secret} が無い`).not.toContain(secret);
    }
  };

  it("429 の後、口の名前と limitedUntil・Issue の fireWait が出る。時刻が過ぎると消え、/state を読んでも fire_ports の行は消えない", async () => {
    const f = await Factory.create("live");
    f.fire.mode = "rate-limited";
    f.fire.retryAfterSeconds = 600;
    // 2 つの Issue の起動の依頼が、同じ口へ同時に積まれる
    await start(f, 13001, "dev-a");
    await start(f, 13002, "dev-a");
    await f.settle();
    // 先に呼んだ依頼が 429 を受け（fireResult が待たせた）、後の依頼は呼ばずに口の待ちで待つ（beginFire が待たせた）
    expect(f.fire.calls).toHaveLength(1);

    const before = await director(f);
    expect(before.ports).toHaveLength(1);
    const until = before.ports[0]?.limited_until ?? 0;
    expect(until).toBeGreaterThan(Date.now());
    expect(before.fires).toEqual([
      { issue: 13001, lease_until: until },
      { issue: 13002, lease_until: until },
    ]);

    const first = await state(f);
    expect(first.body.ports).toEqual([{ port: "default", limitedUntil: until }]);
    expect(fireWaitOf(first.body, 13001)).toEqual({ until, port: "default" });
    expect(fireWaitOf(first.body, 13002)).toEqual({ until, port: "default" });
    expectNoSecrets(first.text);

    // 時刻が過ぎると出ない（受け手には渡さず、時刻だけを進める）。/state は fire_ports の行を消さない
    vi.setSystemTime(until);
    const after = await state(f);
    expect(after.body.ports).toEqual([]);
    expect(fireWaitOf(after.body, 13001)).toBeNull();
    expect(fireWaitOf(after.body, 13002)).toBeNull();
    expect((await director(f)).ports).toEqual(before.ports);
  });

  it("起動中の借り（FIRE_LEASE_MS）の間・起動した後は、fireWait が null", async () => {
    const f = await Factory.create("live");
    f.fire.mode = "rate-limited";
    f.fire.retryAfterSeconds = 300;
    await start(f, 13011, "dev-a");
    await f.settle();
    const until = (await director(f)).ports[0]?.limited_until ?? 0;
    expect(fireWaitOf((await state(f)).body, 13011)).toEqual({ until, port: "default" });

    // 待ちが過ぎた後に依頼を受け直すと、起動中の借りを取る（上限の印は下りる）
    vi.setSystemTime(until);
    const begin = await f.stub.beginFire({ issue: 13011, run: 1, job: "implement" });
    expect(begin).toMatchObject({ go: true, port: "default" });
    expect((await director(f)).fires).toEqual([
      { issue: 13011, lease_until: until + FIRE_LEASE_MS },
    ]);
    const leased = await state(f);
    expect(fireWaitOf(leased.body, 13011)).toBeNull();

    // 起動した後も null
    f.fire.mode = "ok";
    await f.advance(FIRE_LEASE_MS);
    await f.pump();
    expect(await f.planOf(13011)).toMatchObject({ turn: "ai", run: 1 });
    expect(fireWaitOf((await state(f)).body, 13011)).toBeNull();
  });

  it("どの口も 429 なら、ports に全部の口が出て、fireWait の口は決まらず null（いちばん早く空く時刻まで待つ）", async () => {
    const f = await Factory.create("live");
    f.extraVars = { ...THREE };
    const p1 = new FakeFire("rate-limited", { retryAfterSeconds: 900 });
    const p2 = new FakeFire("rate-limited", { retryAfterSeconds: 120 });
    const p3 = new FakeFire("rate-limited", { retryAfterSeconds: 600 });
    ports(f, [URL_1, p1], [URL_2, p2], [URL_3, p3]);
    await start(f, 13021, "dev-a");
    await f.settle();
    const rowsNow = await director(f);
    const limited = new Map(rowsNow.ports.map((r) => [r.port, r.limited_until]));
    const { text, body } = await state(f);
    expect(body.ports.map((p) => p.port)).toEqual([
      "login:dev-a",
      "login:dev-a#2",
      "login:dev-a#3",
    ]);
    for (const p of body.ports) expect(p.limitedUntil).toBe(limited.get(p.port));
    const earliest = Math.min(...limited.values());
    expect(fireWaitOf(body, 13021)).toEqual({ until: earliest, port: null });
    expect(rowsNow.fires).toEqual([{ issue: 13021, lease_until: earliest }]);
    expectNoSecrets(text);
  });
});

describe("GET /state のアカウントの段と口の選び方（Issue #306）", () => {
  type StateBody = {
    firePorts: { port: string; calls: number; remaining: number; holding: string[] }[];
    fireAccounts: { account: string; calls: number; remaining: number; holding: string[] }[];
    firePortOrder: string;
  };

  async function state(f: Factory): Promise<{ text: string; body: StateBody }> {
    const response = await handleState(
      new Request("https://worker.example/state", {
        headers: { authorization: `Bearer ${env.STATE_READ_KEY}` },
      }),
      f.workerEnv(),
    );
    expect(response.status).toBe(200);
    const text = await response.text();
    return { text, body: JSON.parse(text) as StateBody };
  }

  /** dev-a の口の並び。1 つめと 2 つめは同じアカウント（a1）・3 つめは別のアカウント（a2） */
  const ACCOUNTS = {
    ROUTINE_FIRE_PORTS_DEV_A: JSON.stringify([
      { url: URL_1, token: "test-token-1", account: "a1" },
      { url: URL_2, token: "test-token-2", account: "a1" },
      { url: URL_3, token: "test-token-3", account: "a2" },
    ]),
  };

  it("fireAccounts（呼んだアカウントだけ・名前の順）と firePortOrder が出る。most-room は残りの多い口で起動する", async () => {
    const f = await Factory.create("live");
    f.extraVars = { ...ACCOUNTS, FIRE_PORT_ORDER: "most-room" };
    const [p1, p2, p3] = [new FakeFire(), new FakeFire(), new FakeFire()];
    ports(f, [URL_1, p1], [URL_2, p2], [URL_3, p3]);

    const empty = await state(f);
    expect(empty.body.fireAccounts).toEqual([]);
    expect(empty.body.firePortOrder).toBe("most-room");

    // どの口も残りが同じ: 登録の順（1 つめ）
    await start(f, 30601, "dev-a");
    await f.settle();
    // 1 つめは残り 29・2 つめと 3 つめは残り 30: 同じなら登録の順で 2 つめ
    await start(f, 30602, "dev-a");
    await f.settle();
    // 1 つめ・2 つめは残り 29（a1 は 2 回で残り 98）・3 つめは残り 30: 3 つめ
    await start(f, 30603, "dev-a");
    await f.settle();
    expect([p1.calls.length, p2.calls.length, p3.calls.length]).toEqual([1, 1, 1]);

    const { text, body } = await state(f);
    expect(body.firePorts).toEqual([
      { port: "login:dev-a", calls: 1, remaining: 29, holding: [] },
      { port: "login:dev-a#2", calls: 1, remaining: 29, holding: [] },
      { port: "login:dev-a#3", calls: 1, remaining: 29, holding: [] },
    ]);
    expect(body.fireAccounts).toEqual([
      { account: "a1", calls: 2, remaining: 98, holding: [] },
      { account: "a2", calls: 1, remaining: 99, holding: [] },
    ]);
    expect(Object.keys(body)).toContain("firePortOrder");
    for (const secret of [URL_1, URL_2, URL_3, "test-token"]) {
      expect(text, `答えに ${secret} が無い`).not.toContain(secret);
    }
  });

  it("設定が無い・知らない値なら firePortOrder は first（登録の順に、呼べる最初の口）", async () => {
    const f = await Factory.create("live");
    f.extraVars = { ...ACCOUNTS };
    const [p1, p2] = [new FakeFire(), new FakeFire()];
    ports(f, [URL_1, p1], [URL_2, p2]);
    expect((await state(f)).body.firePortOrder).toBe("first");
    await start(f, 30611, "dev-a");
    await start(f, 30612, "dev-a");
    await f.settle();
    expect([p1.calls.length, p2.calls.length]).toEqual([2, 0]);

    f.extraVars = { ...ACCOUNTS, FIRE_PORT_ORDER: "random" };
    expect((await state(f)).body.firePortOrder).toBe("first");
  });
});

describe("アカウントごとに交互に使う（FIRE_PORT_ORDER の rotate。Issue #1928）", () => {
  const HOUR = 60 * 60_000;
  type Port = { url: string; token: string; account?: string };
  const port = (url: string, account?: string): Port => ({
    url,
    token: "test-token",
    ...(account === undefined ? {} : { account }),
  });
  const TWO = [port(URL_1, "a1"), port(URL_2, "a2")];
  const ROTATE = { FIRE_PORT_ORDER: "rotate" };

  /** 枠は広くして、関門で待たせない */
  const setup = async (
    list: Port[] | Record<string, Port[]>,
    vars: Record<string, string> = ROTATE,
    name = "ROUTINE_FIRE_PORTS_DEV_A",
  ) => {
    const f = await Factory.create("live");
    f.extraVars = {
      [name]: JSON.stringify(list),
      WIP_LIMIT_PER_OWNER: "9",
      ...vars,
    };
    const fires = [new FakeFire(), new FakeFire(), new FakeFire()] as const;
    ports(f, [URL_1, fires[0]], [URL_2, fires[1]], [URL_3, fires[2]]);
    return { f, fires };
  };

  /** 起動して回を終える（期限切れの出し直しで、起動を増やさない）。返すのは、呼んだ口 */
  const runOnce = async (f: Factory, issue: number, login = "dev-a") => {
    await start(f, issue, login);
    await f.settle();
    const { token } = await f.claim(issue, 1, `session-${issue}`);
    expect(await f.done(issue, 1, "blocked", token ?? "")).toBe(200);
    await f.settle();
    return (await attempts(issue)).map((r) => r["port"]);
  };

  const runEvery = async (f: Factory, first: number, times: number, gap: number) => {
    const used: unknown[] = [];
    for (let i = 0; i < times; i++) {
      used.push(...(await runOnce(f, first + i)));
      await f.advance(gap);
    }
    return used;
  };

  it("2 時間おきに 4 回起動すると、1・2・1・2 番めの順に使う", async () => {
    const { f } = await setup(TWO);
    expect(await runEvery(f, 192801, 4, 2 * HOUR)).toEqual([
      "login:dev-a",
      "login:dev-a#2",
      "login:dev-a",
      "login:dev-a#2",
    ]);
  });

  it("続けて 2 件起動しても、別のアカウントになる", async () => {
    const { f, fires } = await setup(TWO);
    await start(f, 192811, "dev-a");
    await start(f, 192812, "dev-a");
    await f.settle();
    expect(fires.map((p) => p.calls.length)).toEqual([1, 1, 0]);
  });

  it("429 で待つ・使い切ったアカウントは飛ばし、使えるようになったら順に戻る", async () => {
    const { f, fires } = await setup(TWO);
    fires[0].mode = "rate-limited";
    fires[0].retryAfterSeconds = 3 * 3600;
    expect(await runEvery(f, 192821, 2, HOUR)).toEqual([
      "login:dev-a",
      "login:dev-a#2",
      "login:dev-a#2",
    ]);
    fires[0].mode = "ok";
    await f.advance(2 * HOUR);
    expect(await runEvery(f, 192823, 3, HOUR)).toEqual([
      "login:dev-a",
      "login:dev-a#2",
      "login:dev-a",
    ]);
    // 2 番めが、やり直しても無駄な答えを返す（この依頼では使い切り）
    fires[1].mode = "not-found";
    expect(await runOnce(f, 192826)).toEqual(["login:dev-a#2", "login:dev-a"]);
    fires[1].mode = "ok";
    expect(await runOnce(f, 192827)).toEqual(["login:dev-a#2"]);
  });

  it("休みのアカウントは飛ばし、休みが明けたら順に戻る", async () => {
    const { f } = await setup(TWO);
    await runOnce(f, 192831);
    const until = f.now + 3 * HOUR;
    await runInDurableObject(f.stub, (_i, state) => {
      state.storage.sql.exec(
        "INSERT INTO account_rests (owner, account, until, since) VALUES ('dev-a', 'a2', ?, 0)",
        until,
      );
    });
    expect(await runEvery(f, 192832, 2, HOUR)).toEqual(["login:dev-a", "login:dev-a"]);
    await f.advance(2 * HOUR);
    expect(await runEvery(f, 192834, 2, HOUR)).toEqual(["login:dev-a#2", "login:dev-a"]);
  });

  it("同じアカウントの口が 2 つ、別のアカウントが 1 つなら、起動はアカウントごとに半分ずつ", async () => {
    const { f, fires } = await setup([port(URL_1, "a1"), port(URL_2, "a1"), port(URL_3, "a2")]);
    await runEvery(f, 192841, 6, 2 * HOUR);
    expect(fires.map((p) => p.calls.length)).toEqual([3, 0, 3]);
  });

  it("仕事を指定した口が使える間は、フォールバックを使わない", async () => {
    // 登録の無い人の口: 仕事を指定した 2 つの後に、種類を分けない ROUTINE_FIRE_URL の口
    const { f, fires } = await setup({ implement: TWO }, ROTATE, "ROUTINE_FIRE_PORTS_DEFAULT");
    const fallback = new FakeFire();
    ports(f, [URL_DEFAULT, fallback]);
    await runEvery(f, 192851, 4, 2 * HOUR);
    expect([...fires.slice(0, 2), fallback].map((p) => p.calls.length)).toEqual([2, 2, 0]);
    fires[0].mode = "not-found";
    fires[1].mode = "not-found";
    await runOnce(f, 192855);
    expect(fallback.calls).toHaveLength(1);
    // 指定した口がどれも 429 で待つ間にフォールバックが 5xx を返しても、待ちが明けたら指定した口に戻る
    for (const fire of fires) Object.assign(fire, { mode: "rate-limited", retryAfterSeconds: 60 });
    fallback.mode = "server-error";
    await start(f, 192856, "dev-a");
    await f.settle();
    fires[0].mode = "ok";
    await f.advance(10 * 60_000);
    await f.settle();
    expect((await attempts(192856)).map((r) => [r["port"], r["result"]])).toEqual([
      ["default/implement", "rate-limited"],
      ["default/implement#2", "rate-limited"],
      ["default", "error"],
      ["default/implement", "fired"],
    ]);
  });

  it("5xx が続くと、同じ口を間を空けて MAX_FIRE_FAILURES 回試してから、次に移る", async () => {
    const { f, fires } = await setup(TWO);
    fires[0].mode = "server-error";
    await start(f, 192861, "dev-a");
    await f.settle();
    // 間を空けるので、すぐには 2 番めを呼ばない
    expect(fires[1].calls).toHaveLength(0);
    for (let i = 0; i < 20 && fires[1].calls.length === 0; i++) {
      await f.advance(5 * 60_000);
      await f.settle();
    }
    expect(await attempts(192861)).toEqual([
      ...Array.from({ length: MAX_FIRE_FAILURES }, () => ({
        port: "login:dev-a",
        result: "error",
        http_status: 503,
      })),
      { port: "login:dev-a#2", result: "fired", http_status: 200 },
    ]);
  });

  it("自分の分だけ交互を選んだ人の回だけが交互になり、選んでいない人は、リポジトリの既定と一緒に変わる", async () => {
    const { f } = await setup(TWO, {
      ROUTINE_FIRE_PORTS_DEV_B: JSON.stringify(TWO),
      ROUTINE_FIRE_PORTS_DEFAULT: JSON.stringify(TWO),
    });
    const chosen = ["dev-a", "dev-c"].map((login) => ({ login, order: "rotate" }));
    Object.assign(f.extraVars, { [OWNER_PORT_ORDERS]: chosen });
    const twice = async (first: number, login: string) => [
      ...(await runOnce(f, first, login)),
      ...(await runOnce(f, first + 1, login)),
    ];
    expect(await twice(193001, "dev-a")).toEqual(["login:dev-a", "login:dev-a#2"]);
    expect(await twice(193003, "dev-b")).toEqual(["login:dev-b", "login:dev-b"]);
    expect(await twice(193005, "dev-c"), "自分の口が無い人").toEqual(["default", "default"]);

    f.extraVars = { ...f.extraVars, FIRE_PORT_ORDER: "rotate" };
    expect(await twice(193007, "dev-b")).toEqual(["login:dev-b#2", "login:dev-b"]);
  });

  it("最後に使った順は、選び方によらず、仕事の種類ごとに書く。first は今までどおり 1 番めを使う", async () => {
    const { f, fires } = await setup(TWO, {});
    expect(await runEvery(f, 192871, 2, 2 * HOUR)).toEqual(["login:dev-a", "login:dev-a"]);
    const used = await runInDurableObject(f.stub, (_i, state) =>
      state.storage.sql.exec("SELECT port, kind FROM fire_port_used").toArray(),
    );
    expect(used).toEqual([{ port: "login:dev-a", kind: "implement" }]);

    // 切り替えた直後から 2 番めを使う
    f.extraVars = { ...f.extraVars, FIRE_PORT_ORDER: "rotate" };
    expect(await runOnce(f, 192873)).toEqual(["login:dev-a#2"]);

    // リファインメントは、実装の使われ方によらず 1 番めから
    await runInDurableObject(f.stub, (_i, state) => {
      state.storage.sql.exec("DELETE FROM fire_port_used WHERE port = 'login:dev-a#2'");
    });
    const before = fires[0].calls.length;
    f.github.addLabel(192874, "next:refine");
    f.github.issueAssignees.set(192874, ["dev-a"]);
    await f.webhook(labeled(192874, "next:refine", f.now, "dev-a"));
    await f.settle();
    expect(fires.map((p) => p.calls.length)).toEqual([before + 1, 1, 0]);
  });
});
