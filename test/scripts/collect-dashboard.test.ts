/**
 * ダッシュボードの材料を集める道具の、外を読み書きする所（wrangler の引数・Issue の題・書き出す先）。値はすべて作り物。
 */
import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { describe, it } from "node:test";

import {
  readTitle,
  readTitles,
  wranglerArgs,
  writeDashboard,
} from "../../scripts/collect-dashboard.ts";
import { d1Names, databaseIn } from "../../scripts/dashboard.ts";
import { parseJsonc } from "../../scripts/render-wrangler-config.ts";
import { byCodeUnit } from "../../src/flow/core/order.ts";

describe("wranglerArgs", () => {
  it("リポジトリに入れた wrangler を、PATH から探さずに絶対パスで渡す", () => {
    const [wrangler, ...rest] = wranglerArgs(
      { database: "routines-metrics", mode: "remote" },
      "SELECT 1",
    );
    assert.ok(wrangler !== undefined && isAbsolute(wrangler), wrangler);
    assert.ok(wrangler.endsWith("node_modules/wrangler/bin/wrangler.js"), wrangler);
    assert.ok(existsSync(wrangler));
    assert.deepEqual(rest, [
      "d1",
      "execute",
      "routines-metrics",
      "--remote",
      "--json",
      "--command=SELECT 1",
    ]);
  });

  // 問い合わせは `-- ` のコメントで始まる。`--command` と分けて渡すと、wrangler が SQL を引数と読む
  it("SQL は --command= に続けた 1 つの引数で渡す。--local は決まった文字で渡す", () => {
    const sql = "-- 見本\nSELECT 1;";
    const args = wranglerArgs({ database: "routines-metrics", mode: "local" }, sql);
    assert.deepEqual(args.slice(4), ["--local", "--json", `--command=${sql}`]);
  });

  it("既定の D1 の名前は、リポジトリの wrangler.jsonc にある", () => {
    const config = parseJsonc(
      readFileSync(new URL("../../wrangler.jsonc", import.meta.url), "utf8"),
    );
    assert.equal(databaseIn(d1Names(config), "routines-metrics"), "routines-metrics");
  });
});

describe("readTitle", () => {
  type Seen = { url: string; headers: Record<string, string> };
  const fake = (respond: () => Response | Promise<Response>) => {
    const seen: Seen[] = [];
    const fetcher = ((url: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(url), headers: { ...(init?.headers as Record<string, string>) } });
      return Promise.resolve(respond());
    }) as typeof fetch;
    return { seen, fetcher };
  };
  const json = (body: unknown, status = 200) => Response.json(body, { status });

  it("GitHub の API から題を読む。トークンがあれば Authorization に入れる", async () => {
    const api = fake(() => json({ title: "題" }));
    assert.equal(await readTitle("example-owner/example-app", 12, "tok", api.fetcher), "題");
    assert.equal(
      api.seen[0]?.url,
      "https://api.github.com/repos/example-owner/example-app/issues/12",
    );
    assert.equal(api.seen[0]?.headers["authorization"], "Bearer tok");
  });

  it("トークンが無ければ Authorization を付けない", async () => {
    const api = fake(() => json({ title: "題" }));
    assert.equal(await readTitle("example-owner/example-app", 12, undefined, api.fetcher), "題");
    assert.equal(api.seen[0]?.headers["authorization"], undefined);
  });

  it("読めない（404・制限・通信の失敗）・題が空や文字列でないときは null", async () => {
    assert.equal(await readTitle("o/r", 1, undefined, fake(() => json({}, 404)).fetcher), null);
    assert.equal(
      await readTitle("o/r", 1, undefined, fake(() => json({ title: "" })).fetcher),
      null,
    );
    assert.equal(
      await readTitle("o/r", 1, undefined, fake(() => json({ title: 1 })).fetcher),
      null,
    );
    assert.equal(await readTitle("o/r", 1, undefined, fake(() => json(null)).fetcher), null);
    const broken = fake(() => Promise.reject(new Error("通信の失敗")));
    assert.equal(await readTitle("o/r", 1, undefined, broken.fetcher), null);
  });

  it("題の要る Issue ごとに読む。GH_TOKEN は前後の空白を除き、空ならトークン無し", async () => {
    const api = fake(() => json({ title: "題" }));
    const titles = await readTitles("o/r", [3, 5], { GH_TOKEN: " tok " }, api.fetcher);
    assert.deepEqual(
      [...titles],
      [
        [3, "題"],
        [5, "題"],
      ],
    );
    assert.deepEqual(
      api.seen.map((s) => s.headers["authorization"]),
      ["Bearer tok", "Bearer tok"],
    );
    const none = fake(() => json({ title: "題" }));
    await readTitles("o/r", [3], { GH_TOKEN: "  " }, none.fetcher);
    assert.equal(none.seen[0]?.headers["authorization"], undefined);
  });
});

describe("writeDashboard", () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "dashboard-cwd-")));
  const outside = realpathSync(mkdtempSync(join(tmpdir(), "dashboard-outside-")));
  symlinkSync(outside, join(cwd, "link"));

  it("今のディレクトリの中に、書き出す先を作って JSON を書く。あれば上書きする", () => {
    const out = join(cwd, "dashboard");
    assert.equal(writeDashboard(out, { a: { x: 1 }, b: [] }, cwd), out);
    assert.deepEqual(readdirSync(out).toSorted(byCodeUnit), ["a.json", "b.json"]);
    writeDashboard(out, { a: { x: 2 } }, cwd);
    assert.deepEqual(JSON.parse(readFileSync(join(out, "a.json"), "utf8")), { x: 2 });
  });

  it("外・`..` で出るパス・外を指すシンボリックリンク・今のディレクトリそのものには書かない", () => {
    for (const out of [
      outside,
      join(outside, "new"),
      join(cwd, "..", "new"),
      join(cwd, "link"),
      cwd,
    ])
      assert.throws(() => writeDashboard(out, { a: 1 }, cwd), /外/u, out);
    assert.deepEqual(readdirSync(outside), []);
  });
});
