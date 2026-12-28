/**
 * 管理画面の Worker（src/console/）。Access の印の検証・GitHub でのログイン・口の API
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { verifyAccess } from "../../src/console/access.ts";
import { MANIFEST_PERMISSIONS } from "../../src/console/core/manifest.ts";
import { handleConsole } from "../../src/console/worker.ts";
import { candidatePorts, portAccounts, portOf } from "../../src/dispatch/core/ports.ts";
import { portBookOf } from "../../src/dispatch/ports.ts";
import { forgetStoredApps, withStoredApp } from "../../src/dispatch/stored-app.ts";
import { withStoredPorts } from "../../src/dispatch/stored-ports.ts";
import { WEBHOOK_EVENTS } from "../../src/repository/core/provision.ts";
import {
  APP_PEM,
  AUD,
  type Call,
  FIRE_URL,
  HOST,
  NOW,
  PORTS,
  REPOSITORY,
  TEAM,
  TOKEN,
  accessToken,
  asked,
  b64,
  call,
  consoleEnv,
  cookiePair,
  exchanges,
  port,
  portKey,
  screen,
  seed,
  signIn,
  signer,
  stranger,
  team,
  cleanConsole,
  prepareConsole,
} from "./support/console.ts";

beforeAll(prepareConsole);
afterEach(cleanConsole);

/** ログインの控えが無くても 401 になるので、印だけの合否は門の関数で見る */
const passes = async (token: string, keys = [team.jwk]) => {
  const headers = { "cf-access-jwt-assertion": token };
  const config = { issuer: TEAM, audience: AUD };
  const certs = () => Promise.resolve(Response.json({ keys }));
  return (await verifyAccess(new Request(HOST, { headers }), config, certs, NOW)) !== null;
};

describe("Cloudflare Access の印", () => {
  it("印の無い・署名の合わない・aud の違う・期限の切れた・発行元の違う・方式の違う要求は断る", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect((await call("/api/me", { token: null })).status, "印が無い").toBe(401);
    expect(await passes(await accessToken(team)), "正しい印").toBe(true);
    expect(await passes("a.b.c"), "形が合わない").toBe(false);
    expect(await passes(await accessToken(stranger)), "よその鍵の署名").toBe(false);
    expect(await passes(await accessToken(team, { aud: ["another-app"] })), "aud").toBe(false);
    expect(await passes(await accessToken(team, { exp: NOW / 1000 - 1 })), "期限").toBe(false);
    expect(await passes(await accessToken(team, { nbf: NOW / 1000 + 3600 })), "まだ").toBe(false);
    expect(
      await passes(await accessToken(team, { iss: "https://evil.cloudflareaccess.com" })),
      "発行元",
    ).toBe(false);
    expect(await passes(await accessToken(team, { sub: "" })), "人でない印").toBe(false);
    expect(await passes(await accessToken(team, {}, { alg: "none" })), "方式").toBe(false);
    const tampered = (await accessToken(team)).split(".");
    tampered[1] = b64({ iss: TEAM, aud: [AUD], exp: NOW / 1000 + 600, sub: "someone-else" });
    expect(await passes(tampered.join(".")), "中身の書き換え").toBe(false);
  });

  it("始まりの時刻が、時計のずれ（60 秒）の内なら受ける", async () => {
    const token = await accessToken(team, { nbf: NOW / 1000 + 30, sub: "access-code-a" });
    const { cookie } = await signIn("code-a");
    expect((await call("/api/me", { token, cookie })).status).toBe(200);
  });

  it("断った理由だけを記録に出し、印の中身は出さない", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await passes(await accessToken(team, { aud: ["another-app"] }));
    await passes(await accessToken(team, { exp: NOW / 1000 - 1 }));
    await passes(await accessToken(team, { sub: "" }));
    await passes(await accessToken(team, {}, { kid: undefined }));
    expect(warn.mock.calls).toEqual(
      ["ERR_JWT_CLAIM_VALIDATION_FAILED aud", "expired", "subject", "kid"].map((reason) => [
        "Access の印を確かめられませんでした",
        reason,
      ]),
    );
  });

  it("鍵の ID の無い印は、公開鍵が 1 本でも断る", async () => {
    expect(await passes(await accessToken(team, {}, { kid: undefined }))).toBe(false);
  });

  it("公開鍵を取った直後に鍵が入れ替わっても、取り直して新しい鍵の印を受ける", async () => {
    const next = await signer("team-key-2");
    const keys = [team.jwk];
    expect(await passes(await accessToken(team), keys)).toBe(true);
    keys[0] = next.jwk;
    expect(await passes(await accessToken(next), keys)).toBe(true);
  });

  it("印が通っても、GitHub でログインしていなければ API は使えない", async () => {
    const response = await call("/api/me");
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({
      error: "GitHub でログインしてください",
      login: "/",
      accounts: [],
    });
  });

  it("設定（チームのドメイン・AUD・控えの鍵）が足りなければ、開けずに閉じる", async () => {
    for (const over of [
      { ACCESS_AUD: "" },
      { ACCESS_TEAM_DOMAIN: "https://example.com" },
      { CONSOLE_SESSION_KEY: "short" },
    ]) {
      expect((await call("/api/me", { env: consoleEnv(over) })).status).toBe(503);
    }
    expect(asked, "外へ聞かない").toEqual([]);
    const bare = await handleConsole(new Request(`${HOST}/api/me`), { DB: env.DB }, { screen });
    expect(bare.status, "何も置いていない配り").toBe(503);
  });

  it("公開鍵は覚えて使い回す", async () => {
    await call("/api/me");
    await call("/api/me");
    expect(asked.filter((u) => u.endsWith("/certs"))).toHaveLength(1);
  });
});

describe("GitHub でのログイン", () => {
  it("ログインすると、名前と、入れるアカウント（App のインストール先。小文字）が分かる", async () => {
    const a = await signIn("code-a");
    expect(a.status).toBe(302);
    const me = await call("/api/me", a);
    expect(await me.json()).toEqual({ login: "Dev-A", accounts: ["acme"], others: [] });
    expect(a.cookie, "控えに GitHub のトークンを入れない").not.toContain("gh-code-a");
  });

  it("個人のアカウントは本人だけ（共同作業者は、インストール先に載っていても入れない）", async () => {
    await seed();
    const helper = await signIn("code-helper");
    expect(await (await call("/api/me", helper)).json()).toEqual({
      login: "helper",
      accounts: ["helper"],
      others: [],
    });
    expect((await call(PORTS, helper)).status, "一覧").toBe(403);
    expect((await call(PORTS, { ...helper, method: "PUT", body: port() })).status, "登録").toBe(
      403,
    );
    expect(
      (
        await call(PORTS, {
          ...helper,
          method: "DELETE",
          body: { repository: "acme/app", kind: "", slot: 0 },
        })
      ).status,
      "削除",
    ).toBe(403);
  });

  it("インストール先を読めなければ、ログインは成り立たない（空の控えを残さない）", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const broken = await signIn("code-broken");
    expect(broken.status).toBe(502);
    expect(broken.cookie).toBe("");
  });

  it("始めたブラウザと違う state・知らない code は断る", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const token = await accessToken(team);
    const start = await call("/auth/login", { token });
    const cookie = cookiePair(start, "__Host-factory-console-state");
    expect((await call("/auth/callback?code=code-a&state=forged", { token, cookie })).status).toBe(
      400,
    );
    const state = cookie.split("=")[1];
    expect(
      (await call(`/auth/callback?code=code-a&state=${state}`, { token })).status,
      "Cookie が無い",
    ).toBe(400);
    expect(
      (await call(`/auth/callback?code=unknown&state=${state}`, { token, cookie })).status,
    ).toBe(502);
  });

  it("控えは、Access の人が替わる・期限が過ぎる・書き換えると使えない", async () => {
    const a = await signIn("code-a");
    const other = await accessToken(team, { sub: "access-someone-else" });
    expect((await call("/api/me", { ...a, token: other })).status, "Access の人が違う").toBe(401);
    const later = NOW + 60 * 60 * 1000;
    const fresh = await accessToken(team, { sub: "access-code-a", exp: later / 1000 + 600 });
    expect((await call("/api/me", { ...a, token: fresh, now: later })).status, "期限").toBe(401);
    const [head, body, mac] = a.cookie.split("=")[1]!.split(".");
    const boss = { login: "boss", accounts: ["acme"], view: "", sub: "access-code-a" };
    const forged = b64({ ...boss, exp: NOW / 1000 + 600 });
    const statusOf = async (control: string) =>
      (await call("/api/me", { ...a, cookie: `__Host-factory-console=${control}` })).status;
    expect(await statusOf(`${head}.${body}.${mac}`), "そのまま").toBe(200);
    expect(await statusOf(`${head}.${forged}.${mac}`), "書き換え").toBe(401);
    expect(await statusOf(`${b64({ alg: "none" })}.${forged}.`), "署名が無い").toBe(401);
  });
});

describe("口の API", () => {
  it("登録した口は、D1 に暗号で入り、秘密鍵を持つ本体の Worker が開けて使う。応答・D1・記録にトークンが出ない", async () => {
    const logs = ["log", "warn", "error", "info"].map((level) =>
      vi.spyOn(console, level as "log").mockImplementation(() => undefined),
    );
    await seed();
    const a = await signIn("code-a");
    const saved = await call(PORTS, { ...a, method: "PUT", body: port({ label: "team-a" }) });
    expect(saved.status).toBe(200);
    const listed = await call(PORTS, a);
    const text = `${await saved.text()}${await listed.clone().text()}`;
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain(FIRE_URL);
    expect(await listed.json()).toMatchObject({
      login: "dev-a",
      admin: false,
      ready: true,
      repositories: [REPOSITORY],
      registered: true,
      without: [],
      ports: [
        {
          login: "dev-a",
          repository: REPOSITORY.toLowerCase(),
          kind: "",
          slot: 0,
          label: "team-a",
          token_tail: TOKEN.slice(-4),
          updated_at: NOW,
          current: true,
        },
      ],
    });
    const row = JSON.stringify(await env.DB.prepare("SELECT * FROM fire_ports").first());
    expect(row).not.toContain(TOKEN);
    expect(row).not.toContain(FIRE_URL);
    expect(logs.flatMap((l) => l.mock.calls.flat()).join("\n")).not.toContain(TOKEN);

    const worker = {
      ...env,
      GITHUB_REPOSITORY: REPOSITORY,
      directorName: REPOSITORY,
      FIRE_PORTS_PRIVATE_KEY: portKey.privateJwk,
    } as unknown as Env;
    const book = portBookOf(await withStoredPorts(worker));
    expect(candidatePorts("Dev-A", "implement", book)).toEqual(["login:dev-a"]);
    expect(portOf("login:dev-a", book)).toEqual({ url: FIRE_URL, token: TOKEN });
  });

  it("人は、ほかの人の口を読めず、消せない。管理する人は、見て消せる", async () => {
    await seed();
    const a = await signIn("code-a");
    const b = await signIn("code-b");
    await call(PORTS, { ...a, method: "PUT", body: port() });
    expect(((await (await call(PORTS, b)).json()) as { ports: unknown[] }).ports).toEqual([]);
    const place = { repository: "acme/app", kind: "", slot: 0 };
    const denied = await call(PORTS, {
      ...b,
      method: "DELETE",
      body: { ...place, login: "dev-a" },
    });
    expect(denied.status).toBe(403);
    // 自分の口として消しても、ほかの人の行には当たらない
    const own = await call(PORTS, { ...b, method: "DELETE", body: place });
    expect(await own.json()).toEqual({ removed: 0 });

    const boss = await signIn("code-admin");
    const seen = (await (await call(PORTS, boss)).json()) as {
      admin: boolean;
      ports: unknown[];
      registered: boolean;
      without: string[];
    };
    expect(seen.admin).toBe(true);
    expect(
      [seen.registered, seen.without],
      "ほかの人の口は自分の口に数えない。登録の無い人は環境の値の口で動くので、口の無いリポジトリを出さない",
    ).toEqual([false, []]);
    expect(seen.ports).toHaveLength(1);
    const removed = await call(PORTS, {
      ...boss,
      method: "DELETE",
      body: { ...place, login: "Dev-A" },
    });
    expect(await removed.json()).toEqual({ removed: 1 });
  });

  it("書くのは自分の口だけ（中身に人の名前を書いても、ログインした人の口になる）", async () => {
    await seed();
    const b = await signIn("code-b");
    await call(PORTS, { ...b, method: "PUT", body: { ...port(), login: "dev-a" } });
    const rows = await env.DB.prepare("SELECT login, updated_by FROM fire_ports").all();
    expect(rows.results).toEqual([{ login: "dev-b", updated_by: "dev-b" }]);
  });

  it("入れないアカウント・App の無いアカウントの口には触れない", async () => {
    await seed();
    const outsider = await signIn("code-outsider");
    expect((await call(PORTS, outsider)).status).toBe(403);
    expect((await call(PORTS, { ...outsider, method: "PUT", body: port() })).status).toBe(403);
    const boss = await signIn("code-admin");
    const elsewhere = await call("/api/accounts/other/ports", {
      ...boss,
      method: "PUT",
      body: port(),
    });
    expect(elsewhere.status, "ほかのアカウントのリポジトリ").toBe(400);
  });

  it("画面のヘッダの無い書き込み・ほかの送り元からの書き込みは断る", async () => {
    await seed();
    const a = await signIn("code-a");
    const bare = await call(PORTS, { ...a, method: "PUT", body: port(), headers: {} });
    expect(bare.status).toBe(403);
    const cross = await call(PORTS, {
      ...a,
      method: "PUT",
      body: port(),
      headers: { "x-factory-console": "1", origin: "https://evil.example" },
    });
    expect(cross.status).toBe(403);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM fire_ports").first())?.["n"]).toBe(0);
  });

  it("許していないホストの URL・見ていないリポジトリ・形の合わない中身は断る", async () => {
    await seed();
    const a = await signIn("code-a");
    const put = async (body: unknown) => (await call(PORTS, { ...a, method: "PUT", body })).status;
    expect(await put(port({ url: "https://evil.example/fire" }))).toBe(400);
    expect(await put(port({ url: "http://api.anthropic.com/x" }))).toBe(400);
    expect(await put(port({ url: `${FIRE_URL}?to=https://evil.example` }))).toBe(400);
    expect(await put(port({ repository: "acme/unknown" }))).toBe(400);
    expect(await put(port({ kind: "review" }))).toBe(400);
    expect(await put(port({ slot: -1 }))).toBe(400);
    expect(await put(port({ token: "has space in it" }))).toBe(400);
    expect(await put(port({ label: "bad label!" }))).toBe(400);
    expect(await put(port({ label: "me@example" }))).toBe(400);
    expect(await put(port({ label: " Me+1@Example.com " }))).toBe(200);
    expect(await put([port()])).toBe(400);
    expect(await put(port())).toBe(200);
  });

  it("本体の Worker が鍵を置いていないアカウントには登録できない（理由を返す）", async () => {
    await seed();
    await env.DB.exec("DELETE FROM fire_port_keys");
    const a = await signIn("code-a");
    expect((await call(PORTS, { ...a, method: "PUT", body: port() })).status).toBe(409);
    expect(await (await call(PORTS, a)).json()).toMatchObject({ ready: false });
  });

  it("鍵を替えた後の、前の鍵の口は、登録し直しが要ると分かる", async () => {
    await seed();
    const a = await signIn("code-a");
    await call(PORTS, { ...a, method: "PUT", body: port() });
    await env.DB.exec("UPDATE fire_ports SET key_id = 'before-rotation'");
    const listed = (await (await call(PORTS, a)).json()) as { ports: { current: boolean }[] };
    expect(listed.ports.map((p) => p.current)).toEqual([false]);
  });
});

describe("口の名前だけを変える", () => {
  it("名前だけを変えても、本体の Worker は登録した URL とトークンを開けて、新しい名前で使う。最後の起動も残る", async () => {
    await seed();
    const a = await signIn("code-a");
    await call(PORTS, { ...a, method: "PUT", body: port({ label: "team-a" }) });
    const before = await env.DB.prepare("SELECT * FROM fire_ports").first();
    const place = { repository: REPOSITORY, kind: "", slot: 0 };
    const label = " me@example.com ";
    const renamed = await call(PORTS, { ...a, method: "PATCH", body: { ...place, label } });
    expect(await renamed.json()).toEqual({ renamed: true });
    const after = await env.DB.prepare("SELECT * FROM fire_ports").first();
    expect(after, "名前のほかは変えない").toEqual({ ...before, label: "me@example.com" });

    const worker = {
      ...env,
      GITHUB_REPOSITORY: REPOSITORY,
      directorName: REPOSITORY,
      FIRE_PORTS_PRIVATE_KEY: portKey.privateJwk,
    } as unknown as Env;
    const book = portBookOf(await withStoredPorts(worker));
    expect(portOf("login:dev-a", book)).toEqual({ url: FIRE_URL, token: TOKEN });
    expect(portAccounts(book).get("login:dev-a")).toBe("me@example.com");
  });

  it("名前を変えられるのは自分の口だけ（管理する人も、ほかの人の口は変えられない）。使えない名前・無い口は断る", async () => {
    await seed();
    const a = await signIn("code-a");
    await call(PORTS, { ...a, method: "PUT", body: port({ label: "team-a" }) });
    const place = { repository: "acme/app", kind: "", slot: 0 };
    const patch = async (who: Awaited<ReturnType<typeof signIn>>, body: unknown) =>
      (await call(PORTS, { ...who, method: "PATCH", body })).status;
    const boss = await signIn("code-admin");
    const given = { ...place, login: "dev-a", label: "taken" };
    expect(await patch(boss, given), "管理する人").toBe(404);
    expect(await patch(await signIn("code-b"), given), "ほかの人").toBe(404);
    expect(await patch(await signIn("code-outsider"), given), "入れない人").toBe(403);
    expect(await patch(a, { ...place, slot: 1, label: "main" }), "無い口").toBe(404);
    for (const label of ["日本語", "a b", undefined]) {
      expect(await patch(a, { ...place, label }), String(label)).toBe(400);
    }
    const row = await env.DB.prepare("SELECT label FROM fire_ports").first();
    expect(row).toEqual({ label: "team-a" });
    expect(await patch(a, { ...place, label: "" }), "空にして、名前を外せる").toBe(200);
  });
});

describe("画面", () => {
  it("画面とそのファイルは、Access の印を確かめた後にだけ返す。書き込みの要求には返さない", async () => {
    screen.mockClear();
    for (const path of ["/", "/history", "/assets/index.js"]) {
      expect((await call(path, { token: null })).status, path).toBe(401);
    }
    expect(screen).not.toHaveBeenCalled();
    expect(await (await call("/assets/index.js")).text()).toBe("/assets/index.js");
    expect((await call("/", { method: "PUT" })).status).toBe(404);
    expect(screen).toHaveBeenCalledTimes(1);
  });

  it("口を登録した人には、自分の口が無いリポジトリを出す。結果の無い起動は、無いまま返す", async () => {
    await seed();
    await env.DB.prepare(
      "INSERT INTO repositories (repository, mode, settings, updated_at) VALUES ('Acme/Second', 'shadow', '{}', 0)",
    ).run();
    const a = await signIn("code-a");
    await call(PORTS, { ...a, method: "PUT", body: port() });
    await env.DB.prepare(
      `INSERT INTO routine_fire_attempts (id, issue, run, job, result, http_status, called_at, port, repository)
       VALUES ('c-9', 1, 1, 'implement', NULL, NULL, ?, 'login:dev-a', ?)`,
    )
      .bind(NOW + 1000, REPOSITORY)
      .run();
    const listed = (await (await call(PORTS, a)).json()) as {
      registered: boolean;
      without: string[];
      ports: { last: unknown }[];
    };
    expect([listed.registered, listed.without]).toEqual([true, ["Acme/Second"]]);
    expect(listed.ports.map((p) => p.last)).toEqual([
      { result: null, http_status: null, called_at: NOW + 1000, job: "implement" },
    ]);
    await env.DB.exec("DELETE FROM routine_fire_attempts WHERE id = 'c-9'");
    await env.DB.exec("DELETE FROM repositories WHERE repository = 'Acme/Second'");
  });

  it("口ごとに、最後の起動の結果を出す（ほかの人の口・ほかのリポジトリ・登録より前の起動は混ぜない）", async () => {
    await seed();
    const a = await signIn("code-a");
    await call("/api/accounts/acme/ports", { ...a, method: "PUT", body: port() });
    await call("/api/accounts/acme/ports", {
      ...a,
      method: "PUT",
      body: port({ kind: "refine", slot: 1 }),
    });
    const attempt = (
      id: string,
      at: { repository: string; name: string },
      result: string,
      ms: number,
    ) =>
      env.DB.prepare(
        `INSERT INTO routine_fire_attempts (id, issue, run, job, result, http_status, called_at, port, repository)
         VALUES (?, 1, 1, 'implement', ?, ?, ?, ?, ?)`,
      )
        .bind(id, result, result === "fired" ? 200 : 401, ms, at.name, at.repository)
        .run();
    const mine = { repository: REPOSITORY, name: "login:dev-a" };
    await attempt("c-1", mine, "fired", NOW + 1000);
    await attempt("c-2", mine, "fatal", NOW + 2000);
    await attempt("c-3", { ...mine, name: "login:dev-b" }, "fired", NOW + 2500);
    await attempt("c-5", { ...mine, name: "login:dev-a/refine#2" }, "fired", NOW - 1000);
    await attempt(
      "c-4",
      { repository: "acme/other", name: "login:dev-a/refine#2" },
      "fired",
      NOW + 2500,
    );
    const listed = (await (await call("/api/accounts/acme/ports", a)).json()) as {
      ports: { kind: string; last: unknown }[];
    };
    expect(listed.ports.map((p) => [p.kind, p.last])).toEqual([
      ["", { result: "fatal", http_status: 401, called_at: NOW + 2000, job: "implement" }],
      ["refine", null],
    ]);
    await env.DB.exec("DELETE FROM routine_fire_attempts WHERE id LIKE 'c-%'");
  });
});

const MODES = "/api/accounts/acme/repositories";
const READY = { app_missing: [], claim_key: true, otlp_key: true, port_key: true };
const status = (facts: Record<string, unknown>, at = NOW) =>
  env.DB.prepare(
    "INSERT OR REPLACE INTO worker_status (account, facts, checked_at) VALUES ('acme', ?, ?)",
  )
    .bind(JSON.stringify(facts), at)
    .run();
const modeOf = async () =>
  (
    await env.DB.prepare("SELECT mode FROM repositories WHERE repository = ?")
      .bind(REPOSITORY)
      .first<{ mode: string }>()
  )?.mode;
const put = (who: Call, body: unknown) => call(MODES, { ...who, method: "PUT", body });
const warningsOf = async (response: Response) =>
  ((await response.json()) as { warnings: string[] }).warnings;

describe("リポジトリの動かし方（mode）", () => {
  it("管理する人でなければ、切り替えられない（見ることはできる）", async () => {
    await seed();
    const a = await signIn("code-a");
    const denied = await put(a, { repository: "acme/app", mode: "paused" });
    expect(denied.status).toBe(403);
    expect(await modeOf()).toBe("shadow");
    const seen = (await (await call(MODES, a)).json()) as {
      admin: boolean;
      repositories: unknown[];
    };
    expect(seen.admin).toBe(false);
    expect(seen.repositories).toHaveLength(1);
    const outsider = await signIn("code-outsider");
    expect((await call(MODES, outsider)).status, "入れないアカウント").toBe(403);
  });

  it("live にする前に、気がかり（鍵・口の抜け）を返す。読んだうえでの要求だけを通し、だれがいつ切り替えたかを残す", async () => {
    await seed();
    await status({ ...READY, otlp_key: false });
    const boss = await signIn("code-admin");
    const listed = (await (await call(MODES, boss)).json()) as {
      repositories: { repository: string; mode: string; ports: number; warnings: string[] }[];
    };
    expect(listed.repositories).toMatchObject([
      { repository: REPOSITORY, mode: "shadow", ports: 0 },
    ]);
    expect(listed.repositories[0]?.warnings).toHaveLength(2);

    const first = await put(boss, { repository: "acme/app", mode: "live" });
    expect(first.status).toBe(409);
    const { warnings } = (await first.json()) as { warnings: string[] };
    expect(warnings.join("\n")).toMatch(/OTLP/u);
    expect(warnings.join("\n")).toMatch(/起動用 API がありません/u);
    expect(await modeOf(), "まだ切り替えない").toBe("shadow");

    const second = await put(boss, { repository: "acme/app", mode: "live", confirmed: true });
    expect(await second.json()).toEqual({ changed: true, mode: "live" });
    expect(await modeOf()).toBe("live");
    const changes = await env.DB.prepare(
      "SELECT repository, from_mode, to_mode, changed_by, changed_at FROM repository_mode_changes",
    ).all();
    expect(changes.results).toEqual([
      {
        repository: REPOSITORY,
        from_mode: "shadow",
        to_mode: "live",
        changed_by: "boss",
        changed_at: NOW,
      },
    ]);
  });

  it("気がかりが無ければ、そのまま live にする（口を登録してあり、本体の Worker の様子が新しい）", async () => {
    await seed();
    await status(READY);
    const a = await signIn("code-a");
    await call("/api/accounts/acme/ports", { ...a, method: "PUT", body: port() });
    const boss = await signIn("code-admin");
    expect((await put(boss, { repository: "acme/app", mode: "live" })).status).toBe(200);
    expect(await modeOf()).toBe("live");
  });

  it("本体の Worker の様子が古い・まだ無いことも、気がかりに出す", async () => {
    await seed();
    const boss = await signIn("code-admin");
    const none = await warningsOf(await put(boss, { repository: "acme/app", mode: "live" }));
    expect(none).toHaveLength(1);
    expect(none[0], "様子を置かない訳（アカウントが分からない）が分かる").toMatch(
      /様子がありません.*App も GITHUB_ACCOUNT も置いていない/u,
    );
    const a = await signIn("code-a");
    await call(PORTS, { ...a, method: "PUT", body: port() });
    await status(READY, NOW - 3 * 60 * 60 * 1000);
    const stale = await warningsOf(await put(boss, { repository: "acme/app", mode: "live" }));
    expect(stale).toHaveLength(1);
    expect(stale[0]).toMatch(/古い/u);
  });
});

describe("live にする前の気がかりと、切り替えの行き違い", () => {
  it("App の権限が足りない・読めなかったことを、気がかりに出す（鍵があるだけでは通さない）", async () => {
    await seed();
    const a = await signIn("code-a");
    await call(PORTS, { ...a, method: "PUT", body: port() });
    const boss = await signIn("code-admin");
    const live = () => put(boss, { repository: "acme/app", mode: "live" });

    await status({ ...READY, app_missing: ["issues:write", "checks:read"] });
    const short = await warningsOf(await live());
    expect(short).toHaveLength(1);
    expect(short[0]).toMatch(/権限が足りません: issues:write、checks:read/u);

    await status({ ...READY, app_missing: null });
    const unread = await warningsOf(await live());
    expect(unread).toHaveLength(1);
    expect(unread[0]).toMatch(/権限を読めませんでした/u);
    expect(await modeOf()).toBe("shadow");
  });

  it("口の気がかり: 本体の Worker が口を開ける鍵を持たない・登録が無く環境の値にも無い・環境の値にはある", async () => {
    await seed();
    const boss = await signIn("code-admin");
    const live = () => put(boss, { repository: "acme/app", mode: "live" });

    await status(READY);
    expect((await warningsOf(await live()))[0]).toMatch(
      /環境の値にも起動用 API が無いので、起動できません/u,
    );
    for (const name of ["env_ports", "default_ports", "default_port"]) {
      await status({ ...READY, [name]: true });
      const inEnv = await warningsOf(await live());
      expect(inEnv, name).toHaveLength(1);
      expect(inEnv[0], name).toMatch(/環境の値に起動用 API はありますが.*画面からは分かりません/u);
    }

    const a = await signIn("code-a");
    await call(PORTS, { ...a, method: "PUT", body: port() });
    await status({ ...READY, port_key: false, env_ports: true });
    const locked = await warningsOf(await live());
    expect(locked).toHaveLength(1);
    expect(locked[0]).toMatch(/FIRE_PORTS_PRIVATE_KEY/u);
  });

  it("読んでから書くまでの間に、ほかの人が切り替えたら、書かずに 409 を返す（記録も残さない）", async () => {
    await seed();
    const boss = await signIn("code-admin");
    // 書く直前（batch の前）に、ほかの人の切り替えを挟む
    const raced = {
      prepare: (query: string) => env.DB.prepare(query),
      batch: async (statements: D1PreparedStatement[]) => {
        await env.DB.prepare("UPDATE repositories SET mode = 'live' WHERE repository = ?")
          .bind(REPOSITORY)
          .run();
        return env.DB.batch(statements);
      },
    } as unknown as D1Database;
    const late = await call(MODES, {
      ...boss,
      method: "PUT",
      body: { repository: "acme/app", mode: "paused" },
      env: consoleEnv({ DB: raced }),
    });
    expect(late.status).toBe(409);
    expect(((await late.json()) as { error: string }).error).toMatch(/ほかの人が切り替えました/u);
    expect(await modeOf(), "先の人の切り替えのまま").toBe("live");
    expect(
      (await env.DB.prepare("SELECT COUNT(*) AS n FROM repository_mode_changes").first())?.["n"],
    ).toBe(0);
  });

  it("paused・shadow へは、確かめなしですぐ切り替える。同じ mode なら何も残さない", async () => {
    await seed();
    const boss = await signIn("code-admin");
    expect(await (await put(boss, { repository: "Acme/App", mode: "paused" })).json()).toEqual({
      changed: true,
      mode: "paused",
    });
    expect(await modeOf()).toBe("paused");
    expect(await (await put(boss, { repository: "acme/app", mode: "paused" })).json()).toEqual({
      changed: false,
      mode: "paused",
    });
    expect(
      (await env.DB.prepare("SELECT COUNT(*) AS n FROM repository_mode_changes").first())?.["n"],
    ).toBe(1);
  });

  it("見ていないリポジトリ・ほかのアカウントのリポジトリ・知らない mode は断る", async () => {
    await seed();
    const boss = await signIn("code-admin");
    expect((await put(boss, { repository: "acme/unknown", mode: "paused" })).status).toBe(400);
    expect((await put(boss, { repository: "acme/app", mode: "running" })).status).toBe(400);
    const elsewhere = await call("/api/accounts/other/repositories", {
      ...boss,
      method: "PUT",
      body: { repository: "acme/app", mode: "paused" },
    });
    expect(elsewhere.status).toBe(400);
    expect((await call(MODES, { ...boss, method: "DELETE", body: {} })).status).toBe(405);
    for (const name of ["constructor", "toString", "unknown"]) {
      expect((await call(`/api/accounts/acme/${name}`, boss)).status, name).toBe(404);
    }
    expect(await modeOf()).toBe("shadow");
  });
});

const WORKER = "https://factory-acme.example.workers.dev";
const ready = async (url = WORKER) => {
  await seed();
  await env.DB.prepare(
    "INSERT OR REPLACE INTO worker_status (account, facts, checked_at) VALUES ('acme', ?, ?)",
  )
    .bind(JSON.stringify({ url }), NOW)
    .run();
};
const ACME: unknown = { account: "Acme" };
const begin = (who: Call, body = ACME) => call("/api/apps", { ...who, method: "PUT", body });
/** GitHub の作成の画面から戻る */
const back = async (who: Call, started: Response, code: string) => {
  const { action } = (await started.clone().json()) as { action: string };
  const state = new URL(action).searchParams.get("state") ?? "";
  const cookie = [who.cookie, cookiePair(started, "__Host-factory-console-app")].join("; ");
  return call(`/app/created?code=${code}&state=${encodeURIComponent(state)}`, { ...who, cookie });
};

describe("GitHub App を作る前の確かめ", () => {
  it("App を置く表がまだ無い D1 では、作成の画面へ送らない（code を使った後で置けないと、秘密鍵を失う）", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await ready();
    const boss = await signIn("code-admin");
    await env.DB.exec("ALTER TABLE github_apps RENAME TO github_apps_later");
    try {
      const started = await begin(boss);
      expect(started.status).toBe(503);
      expect(started.headers.get("set-cookie")).toBeNull();
      expect(await started.json()).not.toHaveProperty("manifest");
    } finally {
      await env.DB.exec("ALTER TABLE github_apps_later RENAME TO github_apps");
    }
    expect((await begin(boss)).status).toBe(200);
  });

  it("もう App があるアカウント（画面から作った・本体の Worker が環境の値の App で動いている）は、確かめてから作る", async () => {
    await ready();
    const boss = await signIn("code-admin");
    const again = { account: "acme", confirmed: true };
    await env.DB.prepare("UPDATE worker_status SET facts = ? WHERE account = 'acme'")
      .bind(JSON.stringify({ url: WORKER, app: true }))
      .run();
    const inEnv = await begin(boss);
    expect(inEnv.status).toBe(409);
    expect(((await inEnv.json()) as { warnings: string[] }).warnings).toEqual([
      expect.stringContaining("環境の値の GitHub App"),
    ]);
    expect((await begin(boss, again)).status).toBe(200);

    expect((await back(boss, await begin(boss, again), "mcode-acme")).status).toBe(302);
    const stored = await begin(boss);
    expect(stored.status).toBe(409);
    expect(stored.headers.get("set-cookie")).toBeNull();
    expect(((await stored.json()) as { warnings: string[] }).warnings).toEqual([
      expect.stringContaining("factory-acme"),
    ]);
    expect((await begin(boss, again)).status).toBe(200);
  });
});

describe("リポジトリを足す GitHub の画面", () => {
  const installs = async (who: Call) => {
    const answer = (await (await call("/api/apps", who)).json()) as {
      installs: { account: string }[];
    };
    return answer.installs.filter((one) => one.account === "acme");
  };
  const factsAre = (facts: object) =>
    env.DB.prepare("UPDATE worker_status SET facts = ? WHERE account = 'acme'")
      .bind(JSON.stringify(facts))
      .run();
  const at = (path: string) => [{ account: "acme", url: `https://github.com${path}` }];

  it("本体の Worker が動いている App の画面。名前が分からなければ、入っている App の一覧", async () => {
    await ready();
    const boss = await signIn("code-admin");
    await back(boss, await begin(boss), "mcode-acme");
    expect(await installs(boss), "画面から作った App。様子はまだ前のまま").toEqual(
      at("/apps/factory-acme/installations/new"),
    );
    await factsAre({ app: true, app_slug: "placed-app" });
    expect(await installs(boss), "環境の値の App で動いている").toEqual(
      at("/apps/placed-app/installations/new"),
    );
    for (const facts of [{ app: true }, { app: true, app_slug: "../evil" }]) {
      await factsAre(facts);
      expect(await installs(boss)).toEqual(at("/organizations/acme/settings/installations"));
    }
  });

  it("App をまだ入れていないアカウントの、入れる画面も返す。名指しでログインして入れなければ、名前を残して戻る", async () => {
    await ready();
    await env.DB.prepare(
      "INSERT INTO worker_status (account, facts, checked_at) VALUES ('new-org', ?, 0), ('no-app', '{}', 0)",
    )
      .bind(JSON.stringify({ app: true, app_slug: "factory-new" }))
      .run();
    try {
      const { installs: all } = (await (
        await call("/api/apps", await signIn("code-a"))
      ).json()) as { installs: { account: string }[] };
      expect(all.filter((one) => one.account !== "acme")).toEqual([
        { account: "new-org", url: "https://github.com/apps/factory-new/installations/new" },
      ]);
      const named = await signIn("code-a", "access-new", { account: "new-org" });
      expect(named.location).toBe("/?account=new-org");
    } finally {
      await env.DB.prepare(
        "DELETE FROM worker_status WHERE account IN ('new-org', 'no-app')",
      ).run();
    }
  });

  it("足した後に戻る道は、GitHub の付けた値を読まずに、そのアカウントの App で認可を通り直す", async () => {
    const a = await signIn("code-a");
    const returned = await call("/app/installed/acme?installation_id=999&setup_action=update", a);
    expect(returned.status).toBe(302);
    expect(returned.headers.get("location")).toBe("/auth/login?account=acme");
    const odd = await call("/app/installed/-", a);
    expect(odd.headers.get("location"), "形の合わない名前は、画面の道として扱う").toBeNull();
  });
});

describe("GitHub App を作る（App Manifest）", () => {
  const row = () => env.DB.prepare("SELECT * FROM github_apps WHERE account = 'acme'").first();

  it("管理する人でなければ、作れない（作成の画面へ送る中身も、戻りの道も）", async () => {
    await ready();
    const a = await signIn("code-a");
    expect((await begin(a)).status).toBe(403);
    const boss = await signIn("code-admin");
    const started = await begin(boss);
    expect((await back(a, started, "mcode-acme")).status).toBe(403);
    expect(await row()).toBeNull();
    expect(await (await call("/api/apps", a)).json()).toEqual({
      admin: false,
      apps: [],
      installs: [
        { account: "acme", url: "https://github.com/organizations/acme/settings/installations" },
      ],
    });
  });

  it("作成の画面へ送る中身は、本体の Worker の URL・権限・出来事を持つ、非公開の App の manifest", async () => {
    await ready();
    const boss = await signIn("code-admin");
    const started = await begin(boss);
    expect(started.status).toBe(200);
    const { action, manifest } = (await started.json()) as { action: string; manifest: string };
    expect(action).toMatch(
      /^https:\/\/github\.com\/organizations\/acme\/settings\/apps\/new\?state=/u,
    );
    expect(JSON.parse(manifest)).toEqual({
      name: "factory-acme",
      url: HOST,
      hook_attributes: { url: `${WORKER}/github`, active: true },
      redirect_url: `${HOST}/app/created`,
      callback_urls: [`${HOST}/auth/callback`],
      setup_url: `${HOST}/app/installed/acme`,
      setup_on_update: true,
      public: false,
      default_permissions: MANIFEST_PERMISSIONS,
      default_events: WEBHOOK_EVENTS,
      request_oauth_on_install: false,
    });
    const personal = await begin(boss, { account: "acme", personal: true });
    expect(((await personal.json()) as { action: string }).action).toMatch(
      /^https:\/\/github\.com\/settings\/apps\/new\?state=/u,
    );
  });

  it("本体の Worker が公開鍵と URL を置いていないアカウント・形の合わない名前・https でない URL は断る", async () => {
    const boss = await signIn("code-admin");
    expect((await begin(boss)).status, "様子も公開鍵も無い").toBe(409);
    await ready("http://factory-acme.example.workers.dev");
    expect((await begin(boss)).status, "https でない").toBe(409);
    await ready();
    expect((await begin(boss, { account: "acme/../x" })).status).toBe(400);
    expect((await begin(boss, { account: "other" })).status, "ほかのアカウント").toBe(409);
    expect(
      (await call("/api/apps", { ...boss, method: "PUT", body: {}, headers: {} })).status,
    ).toBe(403);
  });

  it("戻った code を App の値に換え、暗号にして D1 に置く。秘密鍵・Webhook の秘密の値・Client secret は、応答・D1・記録に生で出ない", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await ready();
    const boss = await signIn("code-admin");
    const done = await back(boss, await begin(boss), "mcode-acme");
    expect(done.status).toBe(302);
    expect(done.headers.get("location")).toBe(
      "https://github.com/apps/factory-acme/installations/new",
    );
    const stored = await row();
    expect(stored).toMatchObject({
      app_id: 777,
      slug: "factory-acme",
      client_id: "Iv1.acme",
      updated_by: "boss",
    });
    const seen = [
      JSON.stringify(stored),
      await done.text(),
      logged.mock.calls.flat().join("\n"),
    ].join("\n");
    for (const secret of [
      "test-not-a-real-key",
      "test-hook-secret-M9",
      "test-acme-client-secret",
    ]) {
      expect(seen).not.toContain(secret);
    }

    // 本体の Worker（秘密鍵を持つ）は、開けて使える
    const worker = {
      ...env,
      GITHUB_ACCOUNT: "acme",
      FIRE_PORTS_PRIVATE_KEY: portKey.privateJwk,
    } as unknown as Env;
    forgetStoredApps();
    expect(await withStoredApp(worker)).toMatchObject({
      GITHUB_APP_ID: "777",
      GITHUB_APP_PRIVATE_KEY: APP_PEM,
      GITHUB_WEBHOOK_SECRET: "test-hook-secret-M9",
    });
    const listed = (await (await call("/api/apps", boss)).json()) as { apps: unknown[] };
    expect(listed.apps).toEqual([
      { account: "acme", app_id: 777, slug: "factory-acme", updated_at: NOW, updated_by: "boss" },
    ]);
  });

  it("始めたブラウザでない戻り・別のアカウントにできた App・値の欠けた答え・知らない code は、置かない", async () => {
    await ready();
    const boss = await signIn("code-admin");
    const started = await begin(boss);
    const { action } = (await started.clone().json()) as { action: string };
    const state = new URL(action).searchParams.get("state") ?? "";
    const noCookie = await call(`/app/created?code=mcode-acme&state=${state}`, boss);
    expect(noCookie.status).toBe(400);
    expect((await back(boss, started, "mcode-wrong")).status).toBe(409);
    expect((await back(boss, started, "mcode-partial")).status).toBe(502);
    expect((await back(boss, started, "mcode-unknown")).status).toBe(502);
    expect(await row()).toBeNull();
  });

  it("アカウントを名指ししたログインは、そのアカウントの App で確かめ、入れるアカウントを足す", async () => {
    await ready();
    const boss = await signIn("code-admin");
    await back(boss, await begin(boss), "mcode-acme");
    exchanges.length = 0;

    const first = await signIn("code-outsider", "access-x");
    const second = await signIn("code-a", "access-x", { account: "acme", cookie: first.cookie });
    expect(exchanges).toEqual([
      { client_id: "Iv1.test", client_secret: "test-client-secret" },
      { client_id: "Iv1.acme", client_secret: "test-acme-client-secret" },
    ]);
    // 別の人としてログインし直したら、前の人のアカウントは持ち越さない
    expect(await (await call("/api/me", { ...second })).json()).toEqual({
      login: "Dev-A",
      accounts: ["acme"],
      others: [],
    });
    const third = await signIn("code-admin", "access-y", { account: "acme" });
    const again = await signIn("code-admin", "access-y", { cookie: third.cookie });
    expect(
      ((await (await call("/api/me", again)).json()) as { accounts: string[] }).accounts,
    ).toEqual(["acme", "other"]);
  });
});

describe("環境の値に置いた、ほかのアカウントの App でのログイン", () => {
  const two = () => consoleEnv({ GITHUB_APP_CLIENTS: "Acme:Iv1.acme-env:env-secret, broken" });
  const me = async (who: Call) => (await call("/api/me", { ...who, env: two() })).json();

  it("ログインの前は、名指しでログインできるアカウントの名前だけを、Access を通った人に返す", async () => {
    const token = await accessToken(team);
    for (const path of ["/api/me", PORTS, "/app/created?code=x&state=y"]) {
      const response = await call(path, { token, env: two() });
      expect(response.status, path).toBe(401);
      const body = await response.text();
      expect(JSON.parse(body), path).toMatchObject({ login: "/", accounts: ["acme"] });
      expect(body, path).not.toMatch(/Iv1|secret/u);
    }
    const outside = await call("/api/me", { token: "", env: two() });
    expect(outside.status).toBe(401);
    expect(await outside.text(), "Access を通っていない").not.toContain("acme");
  });

  it("まだ入っていないアカウントとして名前だけを返し、名指しのログインで、その App を使って足す", async () => {
    const first = await signIn("code-outsider", "access-z", { env: two() });
    const listed = await call("/api/me", { ...first, env: two() });
    const body = await listed.text();
    expect(JSON.parse(body)).toEqual({
      login: "outsider",
      accounts: ["elsewhere"],
      others: ["acme"],
    });
    expect(body).not.toMatch(/Iv1|secret/u);

    exchanges.length = 0;
    const added = await signIn("code-outsider-acme", "access-z", {
      account: "acme",
      cookie: first.cookie,
      env: two(),
    });
    expect(exchanges).toEqual([{ client_id: "Iv1.acme-env", client_secret: "env-secret" }]);
    expect(added.location, "足したアカウントを選んだ姿で開く").toBe("/?account=acme");
    expect(await me(added)).toEqual({
      login: "outsider",
      accounts: ["acme", "elsewhere"],
      others: [],
    });
  });

  it("名指しした App で入れるアカウントに無くても、名前を残して開く（画面が、App を入れる道を出す）", async () => {
    const done = await signIn("code-outsider", "access-z", { account: "acme", env: two() });
    expect(done.location).toBe("/?account=acme");
    expect(await me(done)).toEqual({
      login: "outsider",
      accounts: ["elsewhere"],
      others: ["acme"],
    });
  });

  it("画面から作った App があるアカウントは、環境の値より、作った App で確かめる", async () => {
    await env.DB.prepare(
      `INSERT INTO worker_status (account, facts, checked_at) VALUES ('acme', '{"url":"https://worker.example"}', ?)`,
    )
      .bind(NOW)
      .run();
    await seed();
    const boss = await signIn("code-admin");
    const started = await call("/api/apps", { ...boss, method: "PUT", body: { account: "acme" } });
    const cookie = cookiePair(started, "__Host-factory-console-app");
    const state = cookie.slice(cookie.indexOf("=") + 1);
    await call(`/app/created?code=mcode-acme&state=${state}`, {
      ...boss,
      cookie: `${boss.cookie}; ${cookie}`,
    });
    exchanges.length = 0;
    await signIn("code-a", "access-z", { account: "acme", env: two() });
    expect(exchanges).toEqual([
      { client_id: "Iv1.acme", client_secret: "test-acme-client-secret" },
    ]);
  });
});

describe("ログインし直したときの控え", () => {
  it("持ち越したアカウントは、確かめた時から 1 時間を越えて生きない（ログインし直しても延びない）", async () => {
    await seed();
    const minute = 60 * 1000;
    const first = await signIn("code-admin", "access-y");
    const later = NOW + 50 * minute;
    // 今の GitHub の答えには other が無い（外された）
    const again = await signIn("code-admin-narrow", "access-y", {
      cookie: first.cookie,
      now: later,
    });
    expect(
      ((await (await call("/api/me", { ...again, now: later })).json()) as { accounts: string[] })
        .accounts,
    ).toEqual(["acme", "other"]);
    const past = NOW + 60 * minute + 1;
    const token = await accessToken(team, { sub: "access-y", exp: past / 1000 + 600 });
    expect((await call("/api/me", { ...again, token, now: past })).status).toBe(401);
    // 持ち越しの無いログインは、今から 1 時間
    const alone = await signIn("code-admin-narrow", "access-y", { now: later });
    expect((await call("/api/me", { ...alone, token, now: past })).status).toBe(200);
  });
});
