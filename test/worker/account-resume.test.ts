/**
 * 休みの Claude のアカウントの再開。管理画面の API（src/console/account-rest-api.ts）から、本体の Worker の受け口
 * （src/dispatch/account-resume.ts）・オーケストレーター・起動の受け手まで通す。/fire と GitHub は偽物で、名前はすべて作り物
 */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { handleConsole } from "../../src/console/worker.ts";
import type { Director } from "../../src/director/director.ts";
import { handleAccountResume } from "../../src/dispatch/account-resume.ts";
import {
  type IssueSnapshot,
  parseSnapshot,
  type SnapshotRest,
} from "../../src/flow/core/issue-snapshot.ts";
import { START_DEADLINE_MS } from "../../src/flow/core/rules.ts";
import { scopeFor } from "../../src/repository/scope.ts";
import { publishIssues } from "../../src/telemetry/issue-snapshot.ts";
import {
  call,
  cleanConsole,
  consoleEnv,
  HOST,
  NOW,
  prepareConsole,
  REPOSITORY,
  screen,
  seed,
  signIn,
} from "./support/console.ts";
import { Factory } from "./support/factory.ts";
import { FakeFire } from "./support/fake-fire.ts";
import { issueLabel, MIN } from "./support/inputs.ts";
import { clearRecords, rows } from "./support/records.ts";
import { newKey, register } from "./support/stored-port.ts";

const GO = "next:implement";
const RESTS = "/api/accounts/acme/rests";
const REST_MS = 60 * MIN;
/** 口に付ける Claude のアカウントの名前（own は大文字でも登録する） */
type Account = "a1" | "a2" | "A1";
/** 管理画面にログインする人（support/console.ts の台） */
type Login = "code-a" | "code-b" | "code-admin" | "code-lead" | "code-external";
const url = (account: Account) => `https://${account}.invalid/v1/claude_code/routines/trig/fire`;
const port = (account: Account) => ({ url: url(account), token: `test-token-${account}`, account });
const noStore = (db: D1Database): D1Database =>
  new Proxy(db, {
    get: (target, key) => {
      if (key !== "prepare") return Reflect.get(target, key) as unknown;
      return (sql: string) => target.prepare(sql.replace("account_resumes", "not_yet_migrated"));
    },
  });

/** 試験の Issue を作る人（issueLabel の someone）の口と、枠の数 */
async function factory(ports: unknown, limit = 9): Promise<Factory> {
  const f = await Factory.create("live");
  f.extraVars = {
    ROUTINE_FIRE_PORTS_SOMEONE: JSON.stringify(ports),
    WIP_LIMIT_PER_OWNER: String(limit),
  };
  return f;
}

async function start(f: Factory, issue: number): Promise<void> {
  f.github.addLabel(issue, GO);
  await f.webhook(issueLabel(issue, GO, f.now));
  await f.settle();
}

/** 起動が 2 回続けて仕事を受け取らず、その Issue は人待ちになり、アカウントが休む */
async function tire(f: Factory, issue: number): Promise<void> {
  await start(f, issue);
  for (let i = 0; i < 2; i++) {
    await f.advance(START_DEADLINE_MS);
    await f.settle();
  }
}

const restsIn = (f: Factory) =>
  runInDurableObject(f.stub, (_d: Director, { storage }) =>
    storage.sql
      .exec<{ account: string; until: number }>("SELECT account, until FROM account_rests")
      .toArray(),
  );
const restNow = async (f: Factory): Promise<number> => (await restsIn(f))[0]?.until ?? 0;
/** 起動した Issue と回（呼んだ順） */
const fired = (fire: FakeFire): string[] =>
  fire.calls.map(({ body }) => {
    const { issue, run } = JSON.parse((body as { text: string }).text) as Record<string, number>;
    return `${issue}-${run}`;
  });
const resumeRows = () => rows("SELECT * FROM account_resumes ORDER BY created_at, id");
const published = async (): Promise<IssueSnapshot | null> =>
  parseSnapshot(
    (await rows<{ snapshot: string }>("SELECT snapshot FROM issue_snapshots"))[0]?.snapshot ?? null,
  );
const publish = (f: Factory) => publishIssues(f.workerEnv(), { issueMeta: [], issueLabels: [] });

beforeAll(prepareConsole);
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
  await seed();
  await env.DB.prepare(
    "INSERT INTO worker_status (account, facts, checked_at) VALUES ('acme', ?, 0)",
  )
    .bind('{"url":"https://worker.example"}')
    .run();
});
afterEach(async () => {
  vi.useRealTimers();
  await cleanConsole();
  await env.DB.exec("DELETE FROM account_resumes");
  await env.DB.exec("DELETE FROM issue_snapshots");
});

describe("オーケストレーターの再開", () => {
  it("休みの終わりを待たずに、待っている Issue を枠の範囲で起動し、仕事を受け取れば休みが解ける", async () => {
    const f = await factory([port("a1")], 1);
    await tire(f, 101);
    await start(f, 102);
    await start(f, 103);
    expect(fired(f.fire)).toEqual(["101-1", "101-2"]);
    const until = await restNow(f);

    expect(await f.stub.resumeAccount("someone", "a1")).toBe("resumed");
    await f.settle();
    expect(f.now).toBeLessThan(until);
    expect(fired(f.fire).slice(2), "枠は 1 つ").toEqual(["102-1"]);
    expect(await restsIn(f), "解けるまでは、試している姿で残す").toHaveLength(1);

    expect(await f.claim(102, 1, "session-102")).toMatchObject({ claimed: true });
    await f.settle();
    expect(await restsIn(f)).toEqual([]);
    expect(fired(f.fire)).toHaveLength(3);
  });

  it("休みで遅らせた起動の依頼を、すぐに 1 回だけ起動する。再開より前に起動した回の期限切れでは休みに戻らず、後の回が受け取らなければ 1 回で休む", async () => {
    const f = await factory([port("a1")]);
    await start(f, 111);
    await f.advance(MIN);
    await start(f, 112);
    // 112 の 1 回めの期限切れで休みになる。111 の 2 回めは起動した後で、112 の 2 回めは、遅らされている
    await f.advance(START_DEADLINE_MS - MIN);
    await f.settle();
    await f.advance(MIN);
    await f.settle();
    expect(fired(f.fire)).toEqual(["111-1", "112-1", "111-2"]);
    const until = await restNow(f);
    expect(until).toBeGreaterThan(f.now);
    expect(f.fireQueue.map((m) => m.body)).toEqual([{ issue: 112, run: 2, job: "implement" }]);
    const requested = await rows("SELECT * FROM runs WHERE issue = 112 AND run = 2");
    const asked = await rows("SELECT * FROM director_actions WHERE type = 'fire'");

    const resumedAt = f.now;
    expect(await f.stub.resumeAccount("someone", "a1")).toBe("resumed");
    await f.pump();
    expect(f.now, "時計を進めずに起動する").toBe(resumedAt);
    expect(fired(f.fire).slice(3)).toEqual(["112-2"]);
    expect(await rows("SELECT * FROM director_actions WHERE type = 'fire'")).toEqual(asked);
    const [run] = await rows("SELECT * FROM runs WHERE issue = 112 AND run = 2");
    expect(run?.["requested_at"]).toBe(requested[0]?.["requested_at"]);

    // 111 の 2 回め（再開の前に起動）が期限切れになっても、休みに戻らない
    await f.advance(START_DEADLINE_MS - 30_000);
    expect(await f.planOf(111)).toMatchObject({ wait: "expired" });
    expect(await restNow(f)).toBe(resumedAt);
    // 112 の 2 回め（再開の後に起動）の期限切れでは、1 回で休む
    await f.advance(MIN);
    await f.settle();
    expect(await restNow(f)).toBeGreaterThan(f.now + REST_MS - 5 * MIN);

    // 遅らせた元の依頼が届いても、/fire は呼ばない
    await f.advanceTo(until + MIN);
    await f.pump();
    expect(fired(f.fire).filter((name) => name === "112-2")).toHaveLength(1);
    expect(f.fireQueue).toEqual([]);
  });

  it("起動の上限（429）で待つ口は、休みを解いても早めない。休みのほうが遅ければ、上限の終わりに起動する", async () => {
    const f = await factory([port("a1")]);
    await start(f, 121);
    await f.advance(MIN);
    await start(f, 122);
    await f.advanceTo(f.now + START_DEADLINE_MS - 30_000);
    const limited = f.now + 30 * MIN;
    await runInDurableObject(f.stub, (_d: Director, { storage }) => {
      storage.sql.exec("INSERT INTO fire_ports VALUES ('login:someone', ?)", limited);
    });
    await f.advance(MIN);
    await f.settle();
    const before = f.fire.calls.length;
    expect(await restNow(f)).toBeGreaterThan(limited);
    await f.stub.resumeAccount("someone", "a1");
    await f.settle();
    await f.advanceTo(limited - 1000);
    await f.pump();
    expect(f.fire.calls).toHaveLength(before);
    await f.advanceTo(limited + 1000);
    await f.pump();
    expect(f.fire.calls.length).toBeGreaterThan(before);
    expect(new Set(fired(f.fire)).size, "同じ回を 2 回起動しない").toBe(f.fire.calls.length);
  });

  it("同じ人の、ほかのアカウントの 429 だけで待つ依頼は、そのままにする", async () => {
    const f = await factory({ implement: [port("a2")], refine: [port("a1")] });
    const a2 = new FakeFire("rate-limited", { retryAfterSeconds: 1200 });
    f.fireByUrl.set(url("a2"), a2);
    await runInDurableObject(f.stub, (_d: Director, { storage }) => {
      const until = f.now + REST_MS;
      storage.sql.exec("INSERT INTO account_rests VALUES ('someone', 'a1', ?, 0)", until);
    });
    await start(f, 131);
    expect(a2.calls).toHaveLength(1);
    const queued = structuredClone(f.fireQueue);
    expect(queued).toHaveLength(1);
    expect(await f.stub.resumeAccount("someone", "a1")).toBe("resumed");
    await f.settle();
    expect(f.fireQueue).toEqual(queued);
    expect(a2.calls).toHaveLength(1);
  });

  it("2 回続けて押す・解けた後に押す・ほかの人の名前で頼むときは、何も変えず、起動も重ねない", async () => {
    const f = await factory([port("a1")]);
    await tire(f, 141);
    await start(f, 142);
    const until = await restNow(f);
    expect(await f.stub.resumeAccount("dev-b", "a1")).toBe("not-resting");
    expect(await restNow(f)).toBe(until);
    expect(await f.stub.resumeAccount("someone", "a1")).toBe("resumed");
    expect(await f.stub.resumeAccount("someone", "a1")).toBe("not-resting");
    await f.settle();
    await f.claim(142, 1, "session-142");
    await f.settle();
    expect(await f.stub.resumeAccount("someone", "a1")).toBe("not-resting");
    await f.settle();
    expect(fired(f.fire)).toEqual(["141-1", "141-2", "142-1"]);
  });

  it("再開しただけでは、どのアカウントも休みになった知らせを、もう 1 回出さない", async () => {
    const f = await factory([port("a1")]);
    const notices: string[] = [];
    await runInDurableObject(f.stub, (d: Director) => {
      const target = d as unknown as { notify: (n: { kind: string }[]) => Promise<void> };
      target.notify = (sent) => {
        notices.push(...sent.map((n) => n.kind).filter((kind) => kind === "rest"));
        return Promise.resolve();
      };
    });
    await tire(f, 151);
    expect(notices).toEqual(["rest"]);
    await f.stub.resumeAccount("someone", "a1");
    // 試した回も受け取らず、また休む
    await tire(f, 152);
    expect(await restNow(f)).toBeGreaterThan(f.now);
    expect(notices).toEqual(["rest"]);
  });

  it.each(["shadow", "paused"] as const)("%s の間は、再開しない", async (mode) => {
    const f = await factory([port("a1")]);
    await tire(f, 161);
    const until = await restNow(f);
    f.mode = mode;
    expect(await f.stub.resumeAccount("someone", "a1")).toBe("not-live");
    expect(await restNow(f)).toBe(until);
  });
});

describe("管理画面が読む控え", () => {
  it("休みに入る・再開する・延びる・解けると、毎時の控えを待たずに変わり、毎時の控えは引き継ぐ", async () => {
    const f = await factory([port("a1")]);
    await publish(f);
    expect((await published())?.accountRests).toEqual([]);
    const now = async () => ({
      owner: "someone",
      account: "a1",
      until: await restNow(f),
      inUse: true,
    });

    await tire(f, 171);
    const first = await now();
    expect((await published())?.accountRests).toEqual([first]);
    await publish(f);
    expect((await published())?.accountRests).toEqual([first]);

    await f.stub.resumeAccount("someone", "a1");
    expect((await published())?.accountRests).toEqual([await now()]);
    await start(f, 172);
    await f.advance(START_DEADLINE_MS);
    await f.settle();
    const again = await now();
    expect(again.until).toBeGreaterThan(f.now);
    expect((await published())?.accountRests).toEqual([again]);

    await f.stub.resumeAccount("someone", "a1");
    await f.settle();
    await start(f, 173);
    await f.claim(173, 1, "session-173");
    expect((await published())?.accountRests).toEqual([]);
  });

  it("控えの行が無い間に入った休みは、毎時の控えを置いた後に書く。持ち主の無い口の休みは入れない", async () => {
    const f = await factory([port("a1")]);
    await tire(f, 181);
    await runInDurableObject(f.stub, (_d: Director, { storage }) => {
      storage.sql.exec("INSERT INTO account_rests VALUES ('', 'shared', ?, 0)", f.now + REST_MS);
    });
    expect(await published()).toBeNull();
    await publish(f);
    expect((await published())?.accountRests).toEqual([
      { owner: "someone", account: "a1", until: await restNow(f), inUse: true },
    ]);
  });

  it("前の版の Worker が置き直して休みが落ちた控えにも、頼まれれば書き直す", async () => {
    const f = await factory([port("a1")]);
    await publish(f);
    await tire(f, 186);
    const before = await published();
    await env.DB.exec(
      "UPDATE issue_snapshots SET snapshot = json_remove(snapshot, '$.accountRests')",
    );
    expect((await published())?.accountRests).toEqual([]);
    await runInDurableObject(f.stub, (d: Director) => d.restateRests());
    expect(await published()).toEqual(before);
    expect(before?.accountRests).toHaveLength(1);
  });

  it("休みの書き直しを頼めなくても、置いた控えは残り、落ちない", async () => {
    const f = await factory([port("a1")]);
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const working = f.workerEnv();
    const refusing = new Proxy(working.DIRECTOR.getByName(""), {
      get: (target, key) =>
        key === "restateRests"
          ? () => Promise.reject(new Error("届かない（試験）"))
          : (Reflect.get(target, key) as unknown),
    });
    const DIRECTOR = { getByName: () => refusing } as unknown as Env["DIRECTOR"];
    await publishIssues({ ...working, DIRECTOR }, { issueMeta: [], issueLabels: [] });
    expect((await published())?.accountRests).toEqual([]);
    expect(logged.mock.calls.map(([message]) => String(message))).toEqual([
      "アカウントの休みの書き直しを頼めませんでした",
    ]);
  });
});

const put = (accountRests: unknown) =>
  env.DB.prepare("INSERT OR REPLACE INTO issue_snapshots VALUES (?, ?, 0)")
    .bind(REPOSITORY, JSON.stringify({ autoRefine: true, issues: [], accountRests }))
    .run();
const own = (account: Account) =>
  env.DB.prepare(
    `INSERT INTO fire_ports (account, login, repository, kind, slot, label, key_id, wrapped_key, iv,
       ciphertext, token_tail, updated_at, updated_by)
     VALUES ('acme', 'dev-a', 'acme/app', '', 0, ?, 'k', 'w', 'i', 'c', 'tail', 0, 'dev-a')`,
  )
    .bind(account)
    .run();

const signedIn = (code: Login) => signIn(code, `access-${code}`, { now: Date.now() });

async function seen(code: Login) {
  const { token, cookie } = await signedIn(code);
  const response = await call(RESTS, { token, cookie, now: Date.now() });
  return (await response.json<{ repositories: unknown[] }>()).repositories;
}

/** 管理画面の試験の台のリポジトリを受け持つ、本体の Worker */
const atAcme = (f: Factory) =>
  ({ ...f.workerEnv(), GITHUB_REPOSITORY: REPOSITORY }) as unknown as Env;

/** 本体の Worker の代わりに、受け口へそのまま渡す。knocked は、届いた要求の道 */
const into = (f: Factory, knocked: string[] = []) =>
  ((input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    knocked.push(new URL(request.url).pathname);
    return handleAccountResume(request, atAcme(f));
  }) as typeof fetch;

/** dev-a が環境の値の口で動くリポジトリ（REPOSITORY）の、これから 1 時間の休み */
async function restingAtAcme(given: object) {
  const f = await factory([]);
  vi.setSystemTime(NOW);
  Object.assign(f.extraVars, {
    GITHUB_REPOSITORY: REPOSITORY,
    ROUTINE_FIRE_PORTS_DEV_A: JSON.stringify([given]),
  });
  const until = NOW + REST_MS;
  await runInDurableObject(f.stub, (_d: Director, { storage }) => {
    storage.sql.exec("INSERT INTO account_rests VALUES ('dev-a', 'a1', ?, 0)", until);
  });
  return { f, until };
}
const publishAtAcme = (f: Factory) => publishIssues(atAcme(f), { issueMeta: [], issueLabels: [] });

type Press = { body?: object; fetch: typeof fetch; db?: D1Database };
async function press(code: Login, { body = {}, fetch: fetcher, db = env.DB }: Press) {
  const { token, cookie } = await signedIn(code);
  const request = new Request(`${HOST}${RESTS}`, {
    method: "POST",
    headers: { "cf-access-jwt-assertion": token, cookie, "x-factory-console": "1" },
    body: JSON.stringify({ repository: "acme/app", account: "a1", ...body }),
  });
  const given = { fetch: fetcher, now: Date.now, screen };
  const response = await handleConsole(request, consoleEnv({ DB: db }), given);
  return { status: response.status, body: await response.json<Record<string, unknown>>() };
}

describe("画面に出す休み", () => {
  const until = Date.UTC(2100, 0, 1);
  beforeEach(() => vi.setSystemTime(NOW));
  const rest = (given: Partial<SnapshotRest>): SnapshotRest => ({
    owner: "dev-a",
    account: "a1",
    until,
    ...given,
  });

  it("本人の分だけを出す。CONSOLE_ADMINS の人にも、ほかの人の休みは出さない", async () => {
    await put([rest({}), rest({ owner: "dev-b", account: "b1" })]);
    expect(await seen("code-a")).toEqual([
      { repository: REPOSITORY, rests: [{ account: "a1", until, resting: true }] },
    ]);
    expect(await seen("code-admin")).toEqual([{ repository: REPOSITORY, rests: [] }]);
    await env.DB.exec(
      "INSERT INTO repositories (repository, mode, settings, updated_at) VALUES ('Acme/secret', 'live', '{}', 0)",
    );
    const names = (await seen("code-external")).map(
      (r) => (r as { repository: string }).repository,
    );
    await env.DB.exec("DELETE FROM repositories WHERE repository = 'Acme/secret'");
    expect(names, "見られないリポジトリは、名前も出さない").toEqual([REPOSITORY]);
  });

  it.each([
    ["前の版の控え", undefined],
    ["知らない形", [{ who: "dev-a" }]],
    ["空", null],
  ])("%sは、休み無しと読む", async (_, rests) => {
    await put(rests);
    expect(await seen("code-a")).toEqual([{ repository: REPOSITORY, rests: [] }]);
  });

  it("終わりを過ぎた休みは、今も使うアカウントのものだけを、試しているとして出す", async () => {
    await own("A1");
    await put([
      rest({ until: 1 }),
      rest({ account: "renamed", until: 2 }),
      rest({ account: "before" }),
    ]);
    expect(await seen("code-a")).toEqual([
      {
        repository: REPOSITORY,
        rests: [
          { account: "a1", until: 1, resting: false },
          { account: "before", until, resting: true },
        ],
      },
    ]);
  });

  it.each([
    ["使っているアカウント", { inUse: true }, true],
    ["もう使っていないアカウント", { inUse: false }, false],
    ["前の版の控え", {}, true],
  ])("登録の無い人の、終わりを過ぎた休み: %s", async (_, given, shown) => {
    await put([rest({ until: NOW, ...given })]);
    const rests = shown ? [{ account: "a1", until: NOW, resting: false }] : [];
    expect(await seen("code-a")).toEqual([{ repository: REPOSITORY, rests }]);
  });

  it("環境の値の口で動く人には、休みの終わりを過ぎて試している間も、毎時の控えの後も出す", async () => {
    const { f, until: end } = await restingAtAcme(port("a1"));
    await publishAtAcme(f);
    const at = (resting: boolean) => [
      { repository: REPOSITORY, rests: [{ account: "a1", until: end, resting }] },
    ];
    expect(await seen("code-a")).toEqual(at(true));
    vi.setSystemTime(end);
    expect(await seen("code-a")).toEqual(at(false));
    await publishAtAcme(f);
    expect(await seen("code-a")).toEqual(at(false));
  });

  it("使う口を全部消した人には、次の毎時の控えの後は、終わりを過ぎた休みを出さない", async () => {
    const { f, until: end } = await restingAtAcme(port("a1"));
    await publishAtAcme(f);
    vi.setSystemTime(end);
    delete f.extraVars["ROUTINE_FIRE_PORTS_DEV_A"];
    await publishAtAcme(f);
    expect(await seen("code-a")).toEqual([{ repository: REPOSITORY, rests: [] }]);
    expect(await restsIn(f), "休みの行は消さない").toHaveLength(1);
  });

  it("D1 に登録した口を全部消すと、オーケストレーターが毎時の控えの前に読み直して、使っていないと書く", async () => {
    const name = `acme/rests-${crypto.randomUUID()}`;
    await env.DB.prepare(
      "INSERT INTO repositories (repository, mode, settings, updated_at) VALUES (?, 'live', '{}', 0)",
    )
      .bind(name)
      .run();
    const key = await newKey();
    const place = { account: "acme", login: "dev-a", repository: name, kind: "" as const, slot: 0 };
    await register(key.publicJwk, place);
    await env.DB.prepare("UPDATE fire_ports SET label = 'a1' WHERE repository = ?")
      .bind(name)
      .run();
    const director = env.DIRECTOR.getByName(name);
    await runInDurableObject(director, (d: Director, { storage }) => {
      const { scope } = d as unknown as { scope: { base: () => object } };
      scope.base = () => ({ ...env, FIRE_PORTS_PRIVATE_KEY: key.privateJwk });
      storage.sql.exec("INSERT INTO account_rests VALUES ('dev-a', 'a1', ?, 0)", until);
    });
    const hourly = async () => {
      vi.setSystemTime(Date.now() + 60 * MIN);
      const scoped = (await scopeFor(env, name)) as Env;
      await publishIssues(scoped, { issueMeta: [], issueLabels: [] });
      const [row] = await rows<{ snapshot: string }>(
        `SELECT snapshot FROM issue_snapshots WHERE lower(repository) = '${name}'`,
      );
      return parseSnapshot(row?.snapshot ?? null)?.accountRests;
    };
    try {
      expect(await hourly()).toEqual([rest({ inUse: true })]);
      await env.DB.prepare("DELETE FROM fire_ports WHERE repository = ?").bind(name).run();
      expect(await hourly()).toEqual([rest({ inUse: false })]);
    } finally {
      await env.DB.prepare("DELETE FROM repositories WHERE repository = ?").bind(name).run();
    }
  });
});

describe("画面からの再開", () => {
  /** dev-a の休み。/fire は呼ばない */
  async function resting() {
    const f = await factory([port("a1")]);
    const until = f.now + REST_MS;
    await runInDurableObject(f.stub, (_d: Director, { storage }) => {
      storage.sql.exec("INSERT INTO account_rests VALUES ('dev-a', 'a1', ?, 0)", until);
    });
    return { f, until };
  }

  it("本人が押すと再開し、だれがいつ押したかを残す。もう一度押しても誤りにしない", async () => {
    const { f } = await resting();
    const knocked: string[] = [];
    expect(await press("code-a", { fetch: into(f, knocked) })).toEqual({
      status: 200,
      body: { resumed: true },
    });
    expect(await restNow(f)).toBe(f.now);
    expect(knocked).toEqual([`/r/${REPOSITORY}/resume`]);
    expect(await resumeRows()).toMatchObject([
      {
        repository: "acme/app",
        owner: "dev-a",
        account: "a1",
        result: "resumed",
        created_at: f.now,
      },
    ]);
    expect(await press("code-a", { fetch: into(f) })).toEqual({
      status: 200,
      body: { resumed: false },
    });
  });

  it("CONSOLE_ADMINS の人もリポジトリの Admin も、ほかの人の休みは解けない", async () => {
    const { f, until } = await resting();
    for (const code of ["code-admin", "code-lead", "code-b"] as const) {
      expect((await press(code, { fetch: into(f) })).body).toEqual({ resumed: false });
      const forged = await press(code, { fetch: into(f), body: { owner: "dev-a" } });
      expect(forged.body["resumed"]).not.toBe(true);
    }
    expect(await restNow(f)).toBe(until);
  });

  it("見られないリポジトリは、台帳に無いリポジトリと同じ答えで断り、知らせない", async () => {
    const { f } = await resting();
    await env.DB.prepare(
      "INSERT INTO repositories (repository, mode, settings, updated_at) VALUES ('Acme/secret', 'live', '{}', 0)",
    ).run();
    const knocked: string[] = [];
    const ask = (repository: string) =>
      press("code-external", { fetch: into(f, knocked), body: { repository } });
    const hidden = await ask("acme/secret");
    await env.DB.exec("DELETE FROM repositories WHERE repository = 'Acme/secret'");
    expect(hidden.status).toBe(400);
    expect(hidden).toEqual(await ask("acme/unknown"));
    expect((await press("code-a", { fetch: into(f, knocked), body: { account: "" } })).status).toBe(
      400,
    );
    expect(knocked).toEqual([]);
    expect(await resumeRows()).toEqual([]);
  });

  it("本体の Worker に届かない・live でない・表がまだ無いときは、再開できなかったと返す", async () => {
    const { f, until } = await resting();
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const down = () => Promise.reject(new Error("届かない（試験）"));
    const lost = await press("code-a", { fetch: down });
    expect(lost.status).toBe(502);
    expect(lost.body["error"]).toMatch(/再開できませんでした/u);

    f.mode = "shadow";
    expect((await press("code-a", { fetch: into(f) })).status).toBe(409);
    f.mode = "live";
    const early = await press("code-a", { fetch: into(f), db: noStore(env.DB) });
    expect(early.status).toBe(503);
    expect(await restNow(f)).toBe(until);
    logged.mockRestore();
  });

  it("新しい表がまだ無い間も、休みは画面に出て、休みの終わりに自分で起動を再開する", async () => {
    const f = await factory([port("a1")]);
    await env.DB.exec("ALTER TABLE account_resumes RENAME TO account_resumes_later");
    try {
      await publish(f);
      await tire(f, 191);
      await start(f, 192);
      expect((await published())?.accountRests).toHaveLength(1);
      await f.advanceTo(await restNow(f));
      await f.settle();
      expect(fired(f.fire)).toEqual(["191-1", "191-2", "192-1"]);
      expect(await seen("code-a")).toEqual([{ repository: REPOSITORY, rests: [] }]);
    } finally {
      await env.DB.exec("ALTER TABLE account_resumes_later RENAME TO account_resumes");
    }
  });
});

describe("POST /resume", () => {
  const ID = "7b0f1f0a-6c1d-4a53-9d0a-0a4b5c6d7e8f";
  type Asked = { repository?: string; at: number };
  const place = ({ repository = "acme/app", at }: Asked) =>
    env.DB.prepare("INSERT INTO account_resumes VALUES (?, ?, 'someone', 'a1', 'queued', ?)")
      .bind(ID, repository, at)
      .run();
  const knock = (f: Factory, body: unknown) =>
    handleAccountResume(
      new Request("https://worker.example/resume", { method: "POST", body: JSON.stringify(body) }),
      atAcme(f),
    );

  it("置いた頼みを 1 度だけ受ける", async () => {
    const f = await factory([port("a1")]);
    await place({ at: f.now });
    const first = await knock(f, { id: ID });
    expect([first.status, await first.json()]).toEqual([200, { finished: true }]);
    expect((await knock(f, { id: ID })).status).toBe(404);
  });

  it("知らない・古い・別のリポジトリの ID と、形の合わない本文を断り、何も変えない", async () => {
    const f = await factory([port("a1")]);
    await tire(f, 201);
    const until = await restNow(f);
    expect((await knock(f, { id: ID })).status).toBe(404);
    await place({ at: f.now - MIN });
    expect((await knock(f, { id: ID })).status, "古い").toBe(404);
    await env.DB.exec("DELETE FROM account_resumes");
    await place({ repository: "acme/other", at: f.now });
    expect((await knock(f, { id: ID })).status, "別のリポジトリ").toBe(404);
    expect((await knock(f, { id: "1", owner: "someone" })).status).toBe(400);
    expect(await restNow(f)).toBe(until);
    expect(await resumeRows()).toMatchObject([{ result: "queued" }]);
  });

  it("オーケストレーターに届かなければ、頼みを failed で残す", async () => {
    const f = await factory([port("a1")]);
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await place({ at: f.now });
    f.directorDown = true;
    await knock(f, { id: ID });
    expect(await resumeRows()).toMatchObject([{ result: "failed" }]);
    logged.mockRestore();
  });
});
