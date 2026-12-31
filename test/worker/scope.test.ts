/**
 * 台帳のリポジトリの仕事で使う環境変数（src/repository/scope.ts）と、リポジトリの名前のオーケストレーター・リポジトリを載せた依頼
 */
import { createMessageBatch, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Director } from "../../src/director/director.ts";
import { candidatePorts, portOf } from "../../src/dispatch/core/ports.ts";
import {
  carryOwnerPortOrders,
  limitsOf,
  ownerLimitsIn,
  ownerPortOrdersIn,
  portBookOf,
  refineLimitsOf,
} from "../../src/dispatch/ports.ts";
import worker from "../../src/index.ts";
import { chosenApprovalMode } from "../../src/repository/repository.ts";
import {
  directorOf,
  repositoryOfMessage,
  scopeFor,
  scopeOfPrefix,
  watchedScopes,
  withOwnSettings,
} from "../../src/repository/scope.ts";
import { newKey, register, STORED_URL } from "./support/stored-port.ts";

type Sent = { body: unknown };

const insert = (repository: string, mode: string, settings = "{}") =>
  env.DB.prepare(
    "INSERT INTO repositories (repository, mode, settings, updated_at) VALUES (?, ?, ?, 0)",
  )
    .bind(repository, mode, settings)
    .run();

const recordingQueue = (sent: Sent[]) =>
  ({
    send: (body: unknown) => {
      sent.push({ body });
      return Promise.resolve();
    },
    sendBatch: (messages: Iterable<{ body: unknown }>) => {
      for (const message of messages) sent.push({ body: message.body });
      return Promise.resolve();
    },
  }) as unknown as Queue;

const own = { ...env, GITHUB_REPOSITORY: "owner/one", DIRECTOR_MODE: "live" } as unknown as Env;

afterEach(async () => {
  await env.DB.exec("DELETE FROM repositories");
});

describe("scopeFor（台帳のリポジトリの環境変数）", () => {
  it("行があれば、動かし方・設定・リポジトリを重ね、オーケストレーターの名前をリポジトリの名前にする", async () => {
    await insert("owner/two", "shadow", JSON.stringify({ BASE_BRANCH: "develop" }));
    const scoped = (await scopeFor(own, "Owner/Two")) as unknown as Record<string, unknown>;
    expect(scoped.GITHUB_REPOSITORY).toBe("owner/two");
    expect(scoped.DIRECTOR_MODE).toBe("shadow");
    expect(scoped.BASE_BRANCH).toBe("develop");
    expect(scoped.directorName).toBe("owner/two");
    expect(own.GITHUB_REPOSITORY, "もとの env は変えない").toBe("owner/one");
  });

  it("行が無ければ、環境変数のリポジトリは渡した env そのもの、ほかは null", async () => {
    expect(await scopeFor(own, "owner/two")).toBeNull();
    expect(await scopeFor(own, "Owner/One")).toBe(own);
  });

  it("環境変数のリポジトリに行があれば、行を重ね、オーケストレーターの名前は main のまま", async () => {
    await insert("owner/one", "paused");
    const scoped = (await scopeFor(own, "owner/one")) as unknown as Record<string, unknown>;
    expect(scoped.DIRECTOR_MODE).toBe("paused");
    expect(scoped.directorName).toBe("main");
  });

  it("重ねた環境変数のキューは、送る依頼にリポジトリを載せる（もとの依頼は変えない）", async () => {
    await insert("owner/two", "live");
    const sent: Sent[] = [];
    const queue = recordingQueue(sent);
    const scoped = await scopeFor(
      {
        ...own,
        FIRE_QUEUE: queue,
        GITHUB_SYNC_QUEUE: queue,
        ISSUE_LABEL_QUEUE: queue,
        SLACK_QUEUE: queue,
      },
      "owner/two",
    );
    const body = { issue: 1, run: 1, job: "implement" };
    await scoped?.FIRE_QUEUE.sendBatch([{ body }]);
    await scoped?.GITHUB_SYNC_QUEUE.sendBatch([{ body: { kind: "comment", issue: 2 } }]);
    await scoped?.SLACK_QUEUE.send({ kind: "digest", id: "d" });
    await scoped?.ISSUE_LABEL_QUEUE.send({ kind: "issue-label", issue: 3 });
    expect(sent.map((s) => repositoryOfMessage(s.body))).toEqual([
      "owner/two",
      "owner/two",
      "owner/two",
      "owner/two",
    ]);
    expect(sent[0]?.body).toEqual({ ...body, repository: "owner/two" });
    expect(body, "もとの依頼").toEqual({ issue: 1, run: 1, job: "implement" });
  });
});

describe("Merge Mode（行の値と Worker の値）", () => {
  const autonomous = { ...own, MERGE_MODE: "hotl" };
  const modesOf = async (given: typeof autonomous) => {
    const scopes = await Promise.all([
      scopeOfPrefix(given, null),
      scopeFor(given, "owner/one"),
      withOwnSettings(given),
    ]);
    return [...scopes, ...(await watchedScopes(given))].map(
      (scoped) => (scoped as { MERGE_MODE?: string }).MERGE_MODE,
    );
  };

  it("行が無ければ Worker の値、行があれば行の値で、どの入り口も同じ", async () => {
    expect(await modesOf(autonomous)).toEqual(["hotl", "hotl", "hotl", "hotl"]);
    await insert("owner/one", "live", JSON.stringify({ MERGE_MODE: "hitl" }));
    expect(await modesOf(autonomous)).toEqual(["hitl", "hitl", "hitl", "hitl"]);
  });

  it("支払い先の上限の印も、どの入り口でも行の値にし、台帳を読めない間は効かせない", async () => {
    const capped = { ...autonomous, COSTS_CAPPED: "true" };
    const modes = async (given: typeof capped) =>
      (
        await Promise.all([
          scopeOfPrefix(given, null),
          scopeFor(given, "owner/one"),
          withOwnSettings(given),
        ])
      ).map((scoped) => chosenApprovalMode(scoped as object));
    await insert("owner/one", "live", JSON.stringify({ MERGE_MODE: "hotl" }));
    expect(await modes(capped)).toEqual(["hotl", "hotl", "hotl"]);
    const settings = JSON.stringify({ MERGE_MODE: "hotl", COSTS_CAPPED: "true" });
    await env.DB.prepare("UPDATE repositories SET settings = ?").bind(settings).run();
    expect(await modes({ ...capped, COSTS_CAPPED: "false" })).toEqual(
      Array.from({ length: 3 }, () => "high-risk"),
    );
    const DB = {
      prepare: () => {
        throw new Error("D1_ERROR");
      },
    } as unknown as D1Database;
    expect(await modes({ ...capped, DB })).toEqual(["behavior", "behavior", "behavior"]);
  });

  it("Trunk の設定も、リポジトリの載っていない依頼では行の値にする", async () => {
    const settings = {
      TRUNK_MERGE_PROTECTION: "true",
      TRUNK_AUTO_MERGE: "true",
      MERGE_QUEUE_CHECK: "none",
    };
    await insert("owner/one", "live", JSON.stringify(settings));
    expect(await withOwnSettings(own)).toMatchObject(settings);
    await env.DB.prepare("UPDATE repositories SET mode = 'paused'").run();
    expect(await withOwnSettings(own)).toMatchObject({ TRUNK_AUTO_MERGE: undefined });
  });

  it("台帳を読めない間は、Worker の値が自律型でも慎重型にし、Trunk の列にも入れない", async () => {
    await insert("owner/one", "live", JSON.stringify({ MERGE_MODE: "hitl" }));
    const DB = {
      prepare: () => {
        throw new Error("D1_ERROR");
      },
    } as unknown as D1Database;
    expect(await modesOf({ ...autonomous, DB })).toEqual(["hitl", "hitl", "hitl", "hitl"]);
    const trunk = { ...autonomous, DB, TRUNK_AUTO_MERGE: "true" };
    expect(await withOwnSettings(trunk)).toMatchObject({ TRUNK_AUTO_MERGE: undefined });
  });
});

describe("変えさせないファイル（PROTECTED_PATHS と、読めなかった印）", () => {
  const given = { ...own, PROTECTED_PATHS: "WORKER.md" };
  const seen = async (from: typeof given) => {
    const scopes = await Promise.all([
      scopeOfPrefix(from, null),
      scopeFor(from, "owner/one"),
      withOwnSettings(from),
    ]);
    return [...scopes, ...(await watchedScopes(from))].map((scoped) => {
      const { PROTECTED_PATHS, unreadSettings } = scoped as Record<string, unknown>;
      return [PROTECTED_PATHS, unreadSettings];
    });
  };
  const same = (paths: string | undefined, unread: string | undefined) =>
    Array.from({ length: 4 }, () => [paths, unread]);

  it("どの入り口でも、行の値と、行を読めなかった印が同じ", async () => {
    expect(await seen(given)).toEqual(same("WORKER.md", undefined));
    await insert("owner/one", "live", JSON.stringify({ PROTECTED_PATHS: ".claude/" }));
    expect(await seen(given)).toEqual(same(".claude/", undefined));
    const save = (settings: string) =>
      env.DB.prepare("UPDATE repositories SET settings = ?").bind(settings).run();
    await save(JSON.stringify({ PROTECTED_PATHS: 1 }));
    expect(await seen(given)).toEqual(same(undefined, "not-string"));
    await save("{");
    expect(await seen(given)).toEqual(same(undefined, "malformed"));
  });

  it("リポジトリの載っていない依頼でも、AI の回の PR を、行のブランチの形で見分ける", async () => {
    await insert("owner/one", "live", JSON.stringify({ ISSUE_BRANCH: "ai/{issue}" }));
    expect(await withOwnSettings(given)).toMatchObject({ ISSUE_BRANCH: "ai/{issue}" });
  });

  it("台帳を読めない間は、どの入り口でも、読めなかった印が付く", async () => {
    const DB = {
      prepare: () => {
        throw new Error("D1_ERROR");
      },
    } as unknown as D1Database;
    expect(await seen({ ...given, DB })).toEqual(same("WORKER.md", "unavailable"));
  });
});

describe("repositoryOfMessage（依頼に載ったリポジトリ）", () => {
  it("文字列の repository だけを読む", () => {
    expect(repositoryOfMessage({ issue: 1, repository: "owner/two" })).toBe("owner/two");
    expect(repositoryOfMessage({ issue: 1 })).toBeUndefined();
    expect(repositoryOfMessage({ repository: 1 })).toBeUndefined();
    expect(repositoryOfMessage(null)).toBeUndefined();
    expect(repositoryOfMessage(["owner/two"])).toBeUndefined();
  });
});

describe("directorOf（オーケストレーターを引く口）", () => {
  it("重ねていない環境変数は main、重ねた環境変数はリポジトリの名前のオーケストレーターを引く", async () => {
    const names: string[] = [];
    const DIRECTOR = {
      getByName: (name: string) => {
        names.push(name);
        return {};
      },
    } as unknown as Env["DIRECTOR"];
    await insert("owner/two", "live");
    directorOf({ DIRECTOR });
    const scoped = await scopeFor({ ...own, DIRECTOR }, "owner/two");
    if (scoped) directorOf(scoped);
    expect(names).toEqual(["main", "owner/two"]);
  });
});

type Scope = { GITHUB_REPOSITORY?: string; DIRECTOR_MODE?: string; BASE_BRANCH?: string };
const scopeOf = (name: string, now = Date.now()): Promise<Scope> =>
  runInDurableObject(env.DIRECTOR.getByName(name), async (instance: Director) => {
    // 台帳を読み直させる（合図・アラームと同じ道）
    const { scope } = instance as unknown as {
      scope: { refresh: (now: number) => Promise<void>; env: Scope };
    };
    await scope.refresh(now);
    return { ...scope.env };
  });

describe("リポジトリの名前のオーケストレーター", () => {
  it("台帳の行の動かし方・設定で動く", async () => {
    const name = `owner/scope-${crypto.randomUUID()}`;
    await insert(name, "live", JSON.stringify({ BASE_BRANCH: "develop" }));
    const scope = await scopeOf(name);
    expect(scope.GITHUB_REPOSITORY).toBe(name);
    expect(scope.DIRECTOR_MODE).toBe("live");
    expect(scope.BASE_BRANCH).toBe("develop");
  });

  it("同時に進める数は、台帳の行が Worker の環境の値に勝ち、行に無いものは環境の値のまま", async () => {
    const name = `owner/limits-${crypto.randomUUID()}`;
    await insert(name, "live", JSON.stringify({ WIP_LIMIT_PER_OWNER: "5" }));
    const placed = {
      ...own,
      WIP_LIMIT_PER_OWNER: "2",
      WIP_LIMIT_REFINE_SCOPE_PER_OWNER: "4",
      WIP_LIMIT_TOTAL: "9",
    };
    const scoped = (await scopeFor(placed, name)) ?? {};
    expect(limitsOf(scoped)).toEqual({ perOwner: 5, total: 9 });
    expect(refineLimitsOf(scoped)).toEqual({ priority: 1, scope: 4 });
  });

  it("D1 に登録した口を重ねる。D1 の口を読めない間は、前に読めた口のまま動く", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const name = `owner/ports-${crypto.randomUUID()}`;
    await insert(name, "live");
    const key = await newKey();
    await register(key.publicJwk, {
      account: "owner",
      login: "dev-a",
      repository: name,
      kind: "",
      slot: 0,
    });
    const candidates = (base: () => object, now: number) =>
      runInDurableObject(env.DIRECTOR.getByName(name), async (instance: Director) => {
        const { scope } = instance as unknown as {
          scope: { base: () => object; refresh: (now: number) => Promise<void>; env: object };
        };
        scope.base = base;
        await scope.refresh(now);
        const book = portBookOf(scope.env);
        return [candidatePorts("dev-a", "implement", book), portOf("login:dev-a", book)?.url];
      });
    const up = { ...env, FIRE_PORTS_PRIVATE_KEY: key.privateJwk };
    const t = Date.now();
    expect(await candidates(() => up, t)).toEqual([["login:dev-a"], STORED_URL]);

    const failing = {
      prepare: (sql: string) => {
        if (sql.includes("fire_ports")) throw new Error("D1_ERROR: Network connection lost.");
        return env.DB.prepare(sql);
      },
    };
    const down = { ...up, DB: failing };
    expect(await candidates(() => down, t + 60_000)).toEqual([["login:dev-a"], STORED_URL]);
    await env.DB.exec("DELETE FROM fire_ports");
  });

  it("人が自分で選んだ、同時に進める数と起動用 API の使い方を重ねる", async () => {
    const name = `owner/own-${crypto.randomUUID()}`;
    await insert(name, "live", "{}");
    await env.DB.prepare("INSERT INTO owner_limits VALUES (?, 'dev-a', 'implement', 1, 1)")
      .bind(name)
      .run();
    expect(ownerLimitsIn(await scopeOf(name))).toEqual([
      { login: "dev-a", kind: "implement", max: 1, registered: false },
    ]);
    await env.DB.exec("DELETE FROM owner_limits");
    await env.DB.prepare("INSERT INTO owner_port_orders VALUES (?, 'dev-a', 'rotate', 1)")
      .bind(name)
      .run();
    expect(ownerPortOrdersIn(await scopeOf(name, Date.now() + 60_000))).toEqual([
      { login: "dev-a", order: "rotate" },
    ]);
    await env.DB.exec("DELETE FROM owner_port_orders");
  });

  it("起動用 API の使い方は、選んだ人がいないか表がまだ無ければ既定で動き、D1 が答えないときは、前の選択のまま", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const before = { ownerPortOrders: [{ login: "dev-a", order: "rotate" }] };
    const failing = (message: string) => ({
      GITHUB_REPOSITORY: "owner/one",
      DB: {
        prepare: () => {
          throw new Error(message);
        },
      } as unknown as D1Database,
    });
    const bare = { DB: env.DB, GITHUB_REPOSITORY: "owner/one" };
    expect(await carryOwnerPortOrders(bare, before)).toBe(bare);
    const missing = failing("D1_ERROR: no such table: owner_port_orders");
    expect(await carryOwnerPortOrders(missing, before)).toBe(missing);
    const kept = await carryOwnerPortOrders(failing("D1_ERROR: down"), before);
    expect(ownerPortOrdersIn(kept)).toEqual(before.ownerPortOrders);
  });

  it("台帳に行が無ければ、止め札として動く（外へ出さない）", async () => {
    const name = `owner/gone-${crypto.randomUUID()}`;
    const scope = await scopeOf(name);
    expect(scope.GITHUB_REPOSITORY).toBe(name);
    expect(scope.DIRECTOR_MODE).toBe("paused");
  });

  it("オーケストレーター main は、環境変数のリポジトリの行があれば、その動かし方で動く（行を消すと環境変数に戻る）", async () => {
    await insert(env.GITHUB_REPOSITORY.toUpperCase(), "paused");
    const scope = await scopeOf("main");
    expect(scope.GITHUB_REPOSITORY).toBe(env.GITHUB_REPOSITORY);
    expect(scope.DIRECTOR_MODE).toBe("paused");
    await env.DB.exec("DELETE FROM repositories");
    const held = await scopeOf("main", Date.now() + 60_000);
    expect(held.DIRECTOR_MODE).toBe(env.DIRECTOR_MODE);
  });

  it("リポジトリの名前の形でない名前のオーケストレーターは、Worker の環境変数のまま（台帳を読まない）", async () => {
    await insert("owner/two", "paused");
    const scope = await scopeOf(`plain-${crypto.randomUUID()}`);
    expect(scope.GITHUB_REPOSITORY).toBe(env.GITHUB_REPOSITORY);
    expect(scope.DIRECTOR_MODE).toBe(env.DIRECTOR_MODE);
  });
});

describe("キューの受け手（依頼に載ったリポジトリで分ける）", () => {
  const acked = async (bodies: unknown[], queueEnv: Env = env) => {
    const batch = createMessageBatch(
      "routines-metrics-fire",
      bodies.map((body, i) => ({ id: `m${i}`, timestamp: new Date(), body, attempts: 1 })),
    );
    const done: string[] = [];
    for (const message of batch.messages) {
      const ack = message.ack.bind(message);
      Object.defineProperty(message, "ack", {
        value: () => {
          done.push(message.id);
          ack();
        },
      });
    }
    await worker.queue(batch, queueEnv);
    return done;
  };

  it("台帳に無いリポジトリの依頼は、受け取って捨てる（ほかの依頼は今までどおり受ける）", async () => {
    const done = await acked([
      { issue: 1, run: 1, job: "implement", repository: "owner/gone" },
      { not: "a fire request" },
    ]);
    expect(done.toSorted((a, b) => a.localeCompare(b))).toEqual(["m0", "m1"]);
  });

  it("台帳のリポジトリの依頼は、その行の動かし方で受ける（影なら、起動せずに受け取る）", async () => {
    const name = `owner/queue-${crypto.randomUUID()}`;
    await insert(name, "shadow");
    const done = await acked([{ issue: 7, run: 1, job: "implement", repository: name }]);
    expect(done).toEqual(["m0"]);
  });

  it("台帳を読めないときは、台帳のリポジトリの依頼を捨てずに受け直す", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const broken = {
      ...env,
      DB: {
        prepare: () => {
          throw new Error("D1 が落ちている");
        },
      },
    } as unknown as Env;
    const batch = createMessageBatch("routines-metrics-fire", [
      {
        id: "m0",
        timestamp: new Date(),
        body: { issue: 7, run: 1, job: "implement", repository: "owner/two" },
        attempts: 1,
      },
    ]);
    const [message] = batch.messages;
    const retry = vi.spyOn(message, "retry");
    const ack = vi.spyOn(message, "ack");
    await worker.queue(batch, broken);
    expect(retry).toHaveBeenCalledTimes(1);
    expect(ack).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it("束の項目が列挙できなくても（本物の MessageBatch）、キューの名前を読める", async () => {
    const real = createMessageBatch("routines-metrics-fire", [
      { id: "m0", timestamp: new Date(), body: { not: "a fire request" }, attempts: 1 },
    ]);
    const [message] = real.messages;
    const ack = vi.spyOn(message, "ack");
    const hidden = Object.create(
      {},
      {
        queue: { get: () => real.queue, enumerable: false },
        messages: { get: () => real.messages, enumerable: false },
        metadata: { get: () => real.metadata, enumerable: false },
      },
    ) as MessageBatch<unknown>;
    await worker.queue(hidden, env);
    expect(ack).toHaveBeenCalledTimes(1);
    vi.restoreAllMocks();
  });
});
