/**
 * 個人のアカウントのコラボレーターが、招待されたリポジトリの、自分の起動用 API と自分の数だけを扱えること
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  type Call,
  call,
  cleanWithHidden,
  consoleEnv,
  NOW,
  PORTS,
  port,
  prepareConsole,
  REPOSITORY,
  seedWithHidden,
  signIn,
} from "./support/console.ts";

const OWN_LIMITS = "/api/accounts/acme/own-limits";
const MINUTE = 60 * 1000;

beforeAll(prepareConsole);
beforeEach(seedWithHidden);
afterEach(async () => {
  await cleanWithHidden();
  await env.DB.exec("DELETE FROM owner_limits");
});

const send = async (who: Call, method: string, path: string, body: unknown) => {
  const answer = await call(path, { ...who, method, body });
  return { status: answer.status, body: await answer.json() };
};
const accounts = async (who: Call) =>
  ((await (await call("/api/me", who)).json()) as { accounts: string[] }).accounts;

describe("個人のアカウントに入れる人", () => {
  it("コラボレーターは入れて、書き込めるリポジトリだけが見える", async () => {
    const helper = await signIn("code-helper");
    expect(await accounts(helper)).toEqual(["acme", "helper"]);
    expect(await (await call(PORTS, helper)).json()).toMatchObject({ repositories: [REPOSITORY] });
  });

  it("書き込めるリポジトリの無い人（公開のリポジトリを読めるだけの人）は入れない", async () => {
    const reader = await signIn("code-helper-reads");
    expect(await accounts(reader)).toEqual(["helper"]);
    expect((await call(PORTS, reader)).status).toBe(403);
    expect((await send(reader, "PUT", PORTS, port())).status).toBe(403);
  });
});

describe("コラボレーターができること", () => {
  it("自分の起動用 API を登録・名前の変更・削除でき、自分の数を選べる", async () => {
    const helper = await signIn("code-helper");
    const place = { repository: "acme/app", kind: "", slot: 0 };
    expect((await send(helper, "PUT", PORTS, port())).status).toBe(200);
    const kept = await env.DB.prepare("SELECT account, login, repository FROM fire_ports").all();
    expect(kept.results).toEqual([{ account: "acme", login: "helper", repository: "acme/app" }]);
    expect((await send(helper, "PATCH", PORTS, { ...place, label: "main" })).status).toBe(200);
    const limit = { kind: "implement", limit: 2, shown: { own: null, shared: null } };
    const chosen = await send(helper, "PUT", OWN_LIMITS, { repository: "acme/app", ...limit });
    expect(chosen).toEqual({ status: 200, body: { changed: true, limit: 2 } });
    expect((await send(helper, "DELETE", PORTS, place)).body).toEqual({ removed: 1 });
    // 招待されていないリポジトリは、台帳に無いリポジトリと同じ答え
    for (const [path, body] of [
      [PORTS, port()],
      [OWN_LIMITS, limit],
    ] as const) {
      const hidden = await send(helper, "PUT", path, { ...body, repository: "acme/secret" });
      expect(hidden.status, path).toBe(400);
      expect(hidden).toEqual(
        await send(helper, "PUT", path, { ...body, repository: "acme/unknown" }),
      );
    }
  });

  it("分割の案を認める頼みを置ける（書き込みの権限は、本体の Worker が GitHub に聞く）", async () => {
    await env.DB.prepare("INSERT INTO worker_status (account, facts, checked_at) VALUES (?, ?, 0)")
      .bind("acme", JSON.stringify({ url: "https://worker.example" }))
      .run();
    const helper = await signIn("code-helper");
    const ask = { repository: "acme/app", issue: 7, plan: "a".repeat(12) };
    await send(helper, "POST", "/api/accounts/acme/splits", ask);
    const placed = await env.DB.prepare("SELECT login, repository FROM split_approvals").all();
    await env.DB.exec("DELETE FROM split_approvals");
    expect(placed.results).toEqual([{ login: "helper", repository: "acme/app" }]);
  });

  it("招待されていないリポジトリの名前は、どの応答にも出ない", async () => {
    const helper = await signIn("code-helper");
    const paths = [
      "/api/me",
      "/api/apps",
      "/api/accounts/acme/ports",
      "/api/accounts/acme/repositories",
      "/api/accounts/acme/status",
      "/api/accounts/acme/board",
      "/api/accounts/acme/claude",
      "/api/accounts/acme/ask-routine",
      "/api/accounts/acme/slack",
      "/api/accounts/acme/axiom",
      "/api/accounts/acme/slack-users",
      "/api/accounts/acme/slack-channels",
      "/api/accounts/acme/limits",
      "/api/accounts/acme/own-limits",
      "/api/accounts/acme/port-order",
      "/api/accounts/acme/own-port-order",
      "/api/accounts/acme/merge",
      "/api/accounts/acme/local-ci",
      "/api/accounts/acme/handover",
      "/api/accounts/acme/splits",
      "/api/accounts/acme/trunk",
      "/api/accounts/acme/instructions",
      "/api/accounts/acme/rests",
      "/api/accounts/acme/labels",
      "/api/accounts/acme/activity?hours=24&repository=acme/app",
    ];
    for (const path of paths) {
      const answer = await call(path, helper);
      expect(answer.status, path).toBe(200);
      expect((await answer.text()).toLowerCase(), path).not.toMatch(/acme\/sec/u);
    }
    // 名前を指して聞いても、台帳に無いリポジトリと同じ答え
    const hiddenPath = "/api/accounts/acme/activity?hours=24&repository=acme/secret";
    const unknownPath = "/api/accounts/acme/activity?hours=24&repository=acme/unknown";
    const hidden = await send(helper, "GET", hiddenPath, undefined);
    expect(hidden.status).toBe(400);
    expect(hidden).toEqual(await send(helper, "GET", unknownPath, undefined));
  });

  it("GitHub が admin と答えるリポジトリでも、設定・キー・ほかの人の起動用 API・GitHub App は変えられない", async () => {
    const owner = await signIn("code-owner");
    expect((await send(owner, "PUT", PORTS, port())).status).toBe(200);
    const helper = await signIn("code-helper");
    const repository = "acme/app";
    const refused: [method: string, path: string, body: object][] = [
      ["PUT", "/api/accounts/acme/repositories", { repository, mode: "paused" }],
      [
        "PUT",
        "/api/accounts/acme/limits",
        { repository, kind: "implement", limit: 2, shown: null },
      ],
      ["PUT", "/api/accounts/acme/port-order", { repository, order: "rotate", shown: null }],
      [
        "PUT",
        "/api/accounts/acme/merge",
        { repository, target: "all", shown: null, limits_checked: false },
      ],
      ["PUT", "/api/accounts/acme/local-ci", { repository, mode: "observe", shown: "off" }],
      ["PUT", "/api/accounts/acme/handover", { repository, mode: "off", shown: "on" }],
      ["PUT", "/api/accounts/acme/trunk", { repository, feature: "merge-protection", on: true }],
      ["PUT", "/api/accounts/acme/labels", { repository, write: true }],
      ["PUT", "/api/accounts/acme/instructions", { repository, base: 0, instructions: "重く見る" }],
      ["PUT", "/api/accounts/acme/claude", {}],
      ["PUT", "/api/accounts/acme/ask-routine", {}],
      ["POST", "/api/accounts/acme/trials", { repository }],
      ["PUT", "/api/accounts/acme/slack-channels", { repository, channel: "C0TEST" }],
      ["PUT", "/api/accounts/acme/slack-users", { login: "helper", slack_id: "U0TEST" }],
      ["POST", "/api/accounts/acme/slack-tests", { login: "helper" }],
      ["POST", "/api/accounts/acme/rests", { repository, account: "main" }],
      ["DELETE", "/api/accounts/acme/slack", {}],
      ["DELETE", "/api/accounts/acme/axiom", {}],
      ["DELETE", PORTS, { repository, kind: "", slot: 0, login: "acme" }],
      ["PUT", "/api/apps", { account: "acme" }],
    ];
    for (const [method, path, body] of refused) {
      expect((await send(helper, method, path, body)).status, `${method} ${path}`).toBe(403);
    }
  });

  it("CONSOLE_ADMINS の人は、コラボレーターとして入っても、見えるリポジトリの設定を変えられる", async () => {
    const using = consoleEnv({ CONSOLE_ADMINS: "helper" });
    const boss = { ...(await signIn("code-helper")), env: using };
    const body = { repository: "acme/app", mode: "paused" };
    expect((await send(boss, "PUT", "/api/accounts/acme/repositories", body)).status).toBe(200);
  });

  it("リポジトリを足す GitHub の画面は、コラボレーターのアカウントの分を返さない（本体の Worker の様子があっても）", async () => {
    await env.DB.prepare("INSERT INTO worker_status (account, facts, checked_at) VALUES (?, ?, 0)")
      .bind("acme", JSON.stringify({ app: true, app_slug: "factory-acme" }))
      .run();
    const installs = async (code: string) => {
      const answer = await (await call("/api/apps", await signIn(code))).json();
      return (answer as { installs: { account: string }[] }).installs.map((one) => one.account);
    };
    expect(await installs("code-helper")).toEqual(["helper"]);
    expect(await installs("code-owner")).toEqual(["acme"]);
  });
});

describe("コラボレーターから外された人", () => {
  const removed = ["code-helper-removed", "code-helper-reads"];
  const both = consoleEnv({ GITHUB_APP_CLIENTS: "helper:Iv1.helper:test-helper-secret" });

  it.each(removed)("前の Cookie を持ったままログインし直すと、入れない（%s）", async (code) => {
    const first = await signIn("code-helper", "access-h");
    const again = await signIn(code, "access-h", { cookie: first.cookie, now: NOW + MINUTE });
    expect(await accounts({ ...again, now: NOW + MINUTE })).toEqual(["helper"]);
    // 持ち越しが無いので、期限は今から 1 時間
    const session = JSON.parse(
      new TextDecoder().decode(
        Uint8Array.fromBase64(again.cookie.split(".")[1] ?? "", { alphabet: "base64url" }),
      ),
    ) as { exp: number };
    expect(session.exp).toBe((NOW + 61 * MINUTE) / 1000);
  });

  it("別のアカウントの App でログインし直しただけなら、前の期限のまま残り、その後で同じ App に聞き直すと消える", async () => {
    const first = await signIn("code-helper", "access-h", { env: both });
    const later = NOW + 50 * MINUTE;
    const own = await signIn("code-helper-removed", "access-h", {
      account: "helper",
      cookie: first.cookie,
      now: later,
      env: both,
    });
    expect(await accounts({ ...own, now: later, env: both })).toEqual(["acme", "helper"]);
    const rows = await env.DB.prepare(
      "SELECT account, relation, expires_at FROM console_views WHERE account <> '*' ORDER BY account",
    ).all();
    expect(rows.results).toEqual([
      { account: "acme", relation: "collaborator", expires_at: NOW + 60 * MINUTE },
      { account: "helper", relation: "self", expires_at: NOW + 60 * MINUTE },
    ]);
    const again = await signIn("code-helper-removed", "access-h", {
      cookie: own.cookie,
      now: later,
      env: both,
    });
    expect(await accounts({ ...again, now: later, env: both })).toEqual(["helper"]);
  });
});
