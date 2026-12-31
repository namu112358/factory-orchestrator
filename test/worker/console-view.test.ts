/**
 * 管理画面で、本人が GitHub で見られないリポジトリの名前を出さないこと（src/console/view.ts）
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import {
  type Call,
  NOW,
  PORTS,
  call,
  port,
  seed,
  signIn,
  cleanConsole,
  prepareConsole,
} from "./support/console.ts";

beforeAll(prepareConsole);
afterEach(cleanConsole);

const MODES = "/api/accounts/acme/repositories";
const TIMELINE = "/api/accounts/acme/timeline";
const HIDDEN = "Acme/secret";

/** 台帳に 2 つ（app・secret）。secret には、dev-a の口と、切り替えの記録がある */
async function seedSecret(): Promise<void> {
  await seed();
  await env.DB.prepare(
    "INSERT INTO repositories (repository, mode, settings, updated_at) VALUES (?, 'shadow', '{}', 0)",
  )
    .bind(HIDDEN)
    .run();
  const a = await signIn("code-a");
  const saved = await call(PORTS, {
    ...a,
    method: "PUT",
    body: port({ repository: "acme/secret" }),
  });
  expect(saved.status).toBe(200);
  await env.DB.prepare(
    `INSERT INTO repository_mode_changes (repository, from_mode, to_mode, changed_by, changed_at)
     VALUES (?, 'live', 'shadow', 'boss', 1)`,
  )
    .bind(HIDDEN)
    .run();
}

afterEach(async () => {
  await env.DB.prepare("DELETE FROM repositories WHERE repository = ?").bind(HIDDEN).run();
});

const texts = async (who: { token: string; cookie: string }): Promise<string> => {
  const answers = [];
  const more = ["labels", "instructions", "status", "timeline"].map(
    (name) => `/api/accounts/acme/${name}`,
  );
  for (const path of ["/", "/api/me", "/api/apps", PORTS, MODES, ...more]) {
    const response = await call(path, who);
    expect(response.status, path).toBe(200);
    answers.push(await response.text());
  }
  return answers.join("\n").toLowerCase();
};

describe("見られるリポジトリ", () => {
  it.each(["code-external", "code-admin-external"])(
    "見られないリポジトリの名前は、どの応答にも出ない（%s）",
    async (code) => {
      await seedSecret();
      const who = await signIn(code);
      const seen = await texts(who);
      expect(seen).toContain("acme/app");
      expect(seen).not.toContain("secret");
    },
  );

  it("組織のメンバーと、個人のアカウントの本人には、今までどおり全部出る", async () => {
    await seedSecret();
    for (const code of ["code-a", "code-owner"]) {
      const who = await signIn(code);
      const ports = (await (await call(PORTS, who)).json()) as { repositories: string[] };
      expect(ports.repositories, code).toEqual(["Acme/app", HIDDEN]);
      const modes = (await (await call(MODES, who)).json()) as {
        repositories: { repository: string }[];
      };
      expect(
        modes.repositories.map((r) => r.repository),
        code,
      ).toEqual(["Acme/app", HIDDEN]);
      const timeline = (await (await call(TIMELINE, who)).json()) as {
        items: { repository: string }[];
      };
      expect(
        timeline.items.map((item) => item.repository),
        code,
      ).toEqual([HIDDEN]);
    }
  });

  it("登録と切り替えは、見られるリポジトリだけ。見られないことと、台帳に無いことを、答えで分けない", async () => {
    await seedSecret();
    const external = await signIn("code-external");
    const boss = await signIn("code-admin-external");
    const put = async (repository: string) => {
      const response = await call(PORTS, {
        ...external,
        method: "PUT",
        body: port({ repository }),
      });
      return { status: response.status, body: await response.json() };
    };
    const change = async (repository: string) => {
      const body = { repository, mode: "paused" };
      const response = await call(MODES, { ...boss, method: "PUT", body });
      return { status: response.status, body: await response.json() };
    };
    expect((await put("acme/app")).status).toBe(200);
    expect((await put("acme/secret")).status).toBe(400);
    expect(await put("acme/secret")).toEqual(await put("acme/unknown"));
    expect((await change("acme/app")).status).toBe(200);
    expect((await change("acme/secret")).status).toBe(400);
    expect(await change("acme/secret")).toEqual(await change("acme/unknown"));
    const mode = await env.DB.prepare("SELECT mode FROM repositories WHERE repository = ?")
      .bind(HIDDEN)
      .first();
    expect(mode).toEqual({ mode: "shadow" });
  });

  it("見られないリポジトリの口は、管理する人でも消せない。自分の口は、見られなくなっても消せる", async () => {
    await seedSecret();
    const place = { repository: "acme/secret", kind: "", slot: 0 };
    const boss = await signIn("code-admin-external");
    const others = await call(PORTS, {
      ...boss,
      method: "DELETE",
      body: { ...place, login: "dev-a" },
    });
    expect(await others.json()).toEqual({ removed: 0 });

    await env.DB.exec("UPDATE fire_ports SET login = 'ext'");
    const external = await signIn("code-external");
    const listed = (await (await call(PORTS, external)).json()) as Record<string, unknown>;
    expect(
      listed,
      "口があることは分かる（環境の値の口を使わないので、app は起動されない）",
    ).toMatchObject({
      registered: true,
      ports: [],
      without: ["Acme/app"],
    });
    const own = await call(PORTS, { ...external, method: "DELETE", body: place });
    expect(await own.json()).toEqual({ removed: 1 });
  });
});

describe("見られるリポジトリの控え", () => {
  it("2 ページめのリポジトリも読む", async () => {
    await seedSecret();
    const many = (await (await call(PORTS, await signIn("code-many"))).json()) as {
      repositories: string[];
    };
    expect(many.repositories).toEqual(["Acme/app"]);
  });

  it("見られるリポジトリを読めなければログインは成り立たない。止めてあるインストール先は、空として扱う", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const unlisted = await signIn("code-unlisted");
    expect([unlisted.status, unlisted.cookie]).toEqual([502, ""]);
    await seedSecret();
    const suspended = await signIn("code-suspended");
    expect(suspended.status).toBe(302);
    const other = await call("/api/accounts/other/ports", suspended);
    expect(await other.json()).toMatchObject({ repositories: [], ports: [] });
  });

  it("App は入っているのに台帳に無いリポジトリを、見られるものだけ出す", async () => {
    await seedSecret();
    const missing = async (code: string) => {
      const answer = await call(MODES, await signIn(code));
      return ((await answer.json()) as { unregistered: string[] }).unregistered;
    };
    expect(await missing("code-a"), "台帳にある app・secret は出ない").toEqual(["acme/second"]);
    expect(await missing("code-external")).toEqual([]);
  });

  it("ログインし直して持ち越したアカウントは、前に確かめた範囲のまま。もう 1 度聞いたアカウントは、新しい範囲になる", async () => {
    await seedSecret();
    const names = async (who: { token: string; cookie: string }) =>
      ((await (await call(PORTS, who)).json()) as { repositories: string[] }).repositories;
    const wide = await signIn("code-admin", "access-y");
    expect(await names(wide)).toEqual(["Acme/app", HIDDEN]);
    const narrow = await signIn("code-admin-external", "access-y", { cookie: wide.cookie });
    expect(await names(narrow), "聞き直した acme").toEqual(["Acme/app"]);
    const kept = await env.DB.prepare(
      "SELECT account, repositories FROM console_views ORDER BY rowid DESC LIMIT 2",
    ).all<{ account: string; repositories: string }>();
    expect(
      kept.results.map((r) => [r.account, JSON.parse(r.repositories) as unknown]),
      "持ち越した other",
    ).toEqual([
      ["other", ["other/tool"]],
      ["acme", ["acme/app"]],
    ]);
  });

  it("期限の切れた控えは、次のログインで D1 から消える。控えの行が無ければ、ログインし直させる", async () => {
    await seedSecret();
    await signIn("code-external");
    const later = NOW + 60 * 60 * 1000;
    const next = await signIn("code-a", "access-code-a", { now: later });
    const left = await env.DB.prepare("SELECT COUNT(DISTINCT id) AS n FROM console_views").first();
    expect(left).toEqual({ n: 1 });
    await env.DB.exec("DELETE FROM console_views");
    const empty = await call(PORTS, { ...next, now: later });
    expect(empty.status).toBe(401);
  });

  it("控えの表がまだ無い D1 では、ログインを断る", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await env.DB.exec("ALTER TABLE console_views RENAME TO console_views_away");
    try {
      const a = await signIn("code-a");
      expect([a.status, a.cookie]).toEqual([503, ""]);
    } finally {
      await env.DB.exec("ALTER TABLE console_views_away RENAME TO console_views");
    }
  });
});

describe("ログアウト", () => {
  const leave = (who: { token: string; cookie: string }, more: Partial<Call> = {}) =>
    call("/api/session", { ...who, method: "DELETE", body: {}, ...more });

  it("Cookie と D1 の控えを消す。写してあった前の Cookie では、もう何も読めず、アカウントも持ち越せない", async () => {
    await seedSecret();
    const a = await signIn("code-admin", "access-y");
    const other = await signIn("code-a");
    const done = await leave(a);
    expect(done.status).toBe(200);
    expect(done.headers.get("set-cookie")).toMatch(/^__Host-factory-console=; .*Max-Age=0$/u);
    for (const path of ["/api/me", "/api/apps", PORTS, "/api/accounts/acme/claude"]) {
      expect((await call(path, a)).status, path).toBe(401);
    }
    expect((await call(PORTS, other)).status, "ほかの人のログインは切れない").toBe(200);
    const again = await signIn("code-admin-narrow", "access-y", { cookie: a.cookie });
    const me = (await (await call("/api/me", again)).json()) as { accounts: string[] };
    expect(me.accounts).toEqual(["acme"]);
  });

  it("入れるアカウントが無い人も、ログインし直す前の Cookie も、ログアウトの後は使えない", async () => {
    await seed();
    const alone = await signIn("code-none");
    expect((await call("/api/apps", alone)).status).toBe(200);
    expect((await leave(alone)).status).toBe(200);
    expect((await call("/api/apps", alone)).status).toBe(401);

    const first = await signIn("code-a", "access-x");
    const second = await signIn("code-a", "access-x", { cookie: first.cookie });
    expect((await call(PORTS, second)).status).toBe(200);
    expect((await call(PORTS, first)).status, "入れ替えた時に切れる").toBe(401);
    expect((await leave(second)).status).toBe(200);
    const rows = await env.DB.prepare("SELECT COUNT(*) AS n FROM console_views").first();
    expect(rows).toEqual({ n: 0 });
  });

  it("ほかのサイトからと、DELETE でない要求では、ログアウトしない", async () => {
    await seed();
    const a = await signIn("code-a");
    expect((await leave(a, { headers: {} })).status).toBe(403);
    const headers = { "x-factory-console": "1", origin: "https://evil.example" };
    expect((await leave(a, { headers })).status).toBe(403);
    expect((await call("/api/session", a)).status).toBe(405);
    expect((await call("/api/me", a)).status).toBe(200);
  });

  it("控えを消せなければ、断って、Cookie を残す", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await seed();
    const a = await signIn("code-a");
    await env.DB.exec(
      "CREATE TRIGGER keep_views BEFORE DELETE ON console_views BEGIN SELECT RAISE(ABORT, 'no'); END",
    );
    try {
      const failed = await leave(a);
      expect([failed.status, failed.headers.get("set-cookie")]).toEqual([503, null]);
    } finally {
      await env.DB.exec("DROP TRIGGER keep_views");
    }
    expect((await call("/api/me", a)).status).toBe(200);
  });
});
