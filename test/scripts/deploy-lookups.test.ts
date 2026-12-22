/**
 * 置いていない配りの値を Cloudflare から引く決め方。値はすべて作り物。
 */
import assert from "node:assert/strict";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";

import {
  type Answer,
  appJwt,
  databaseIdOf,
  derive,
  derivePrAuthor,
  prAuthorOf,
  lookup,
  subdomainOf,
  workerUrl,
} from "../../scripts/deploy-lookups.ts";

const ACCOUNT = "0123456789abcdef0123456789abcdef";
const ID = "abcdef01-2345-6789-abcd-ef0123456789";
const ok = (result: unknown): Answer => ({ status: 200, body: { success: true, result } });
const reasonOf = (found: { ok: boolean; reason?: string }): string => found.reason ?? "";

/** 偽の API。呼ばれたパスを残す */
const fake = (answers: { subdomain?: Answer; d1?: Answer }) => {
  const asked: string[] = [];
  const get = (path: string): Promise<Answer> => {
    asked.push(path);
    const answer = path.endsWith("/workers/subdomain") ? answers.subdomain : answers.d1;
    return Promise.resolve(answer ?? { status: 500, body: undefined });
  };
  return { asked, get };
};

describe("subdomainOf", () => {
  it("サブドメインを読む", () => {
    assert.deepEqual(subdomainOf(ok({ subdomain: "example-sub" })), {
      ok: true,
      value: "example-sub",
    });
    assert.equal(
      workerUrl("factory-example-app", "example-sub"),
      "https://factory-example-app.example-sub.workers.dev",
    );
  });

  it("まだ無い・届かない・権限が無い・読めない答えでは、理由を返す（答えの中身は入れない）", () => {
    const secret = "do-not-print";
    const cases: [Answer, RegExp][] = [
      [
        { status: 404, body: { errors: [{ message: secret }] } },
        /まだ無いか、アカウントの ID が違う/u,
      ],
      [ok({ subdomain: null }), /まだ無い/u],
      [ok({}), /まだ無い/u],
      [{ status: 0, body: undefined }, /届かない/u],
      [
        { status: 403, body: { errors: [{ message: secret }] } },
        /HTTP 403.*Workers Scripts の編集/u,
      ],
      [{ status: 401, body: undefined }, /HTTP 401/u],
      [{ status: 500, body: secret }, /HTTP 500/u],
      [{ status: 200, body: secret }, /まだ無い/u],
      [ok({ subdomain: `x\n::add-mask::${secret}` }), /読めない/u],
      [ok({ subdomain: "a.b" }), /読めない/u],
      [ok({ subdomain: 1 }), /読めない/u],
    ];
    for (const [answer, reason] of cases) {
      const found = subdomainOf(answer);
      assert.equal(found.ok, false);
      assert.match(reasonOf(found), reason);
      assert.ok(!reasonOf(found).includes(secret));
    }
  });
});

describe("databaseIdOf", () => {
  const db = (name: string, uuid: unknown = ID) => ({ name, uuid });

  it("名前の完全一致の 1 つの ID を引く（API は部分一致で返す）", () => {
    const answer = ok([db("factory-records-old", "x"), db("factory-records"), db("factory")]);
    assert.deepEqual(databaseIdOf(answer, "factory-records"), { ok: true, value: ID });
  });

  it("見つからない・2 つ以上ある・読めない答えでは止める", () => {
    const cases: [Answer, RegExp][] = [
      [ok([]), /アカウントに無い/u],
      [ok([db("factory-records-old")]), /アカウントに無い/u],
      [ok([db("factory-records"), db("factory-records")]), /2 つ以上ある/u],
      [ok([db("factory-records", "not-a-uuid")]), /読めない/u],
      [ok([db("factory-records", null)]), /読めない/u],
      [ok({}), /読めない/u],
      [{ status: 403, body: undefined }, /HTTP 403.*D1 の編集/u],
      [{ status: 0, body: undefined }, /届かない/u],
    ];
    for (const [answer, reason] of cases) {
      const found = databaseIdOf(answer, "factory-records");
      assert.equal(found.ok, false);
      assert.match(reasonOf(found), reason);
    }
  });
});

describe("lookup", () => {
  it("頼まれたものだけを読み、URL を組み立て、伏せる値を返す", async () => {
    const api = fake({
      subdomain: ok({ subdomain: "example-sub" }),
      d1: ok([{ name: "d", uuid: ID }]),
    });
    const r = await lookup(
      { accountId: ACCOUNT, workerName: "factory-example-app", databaseName: "d" },
      api.get,
    );
    assert.deepEqual(api.asked, [
      `/accounts/${ACCOUNT}/workers/subdomain`,
      `/accounts/${ACCOUNT}/d1/database?name=d`,
    ]);
    assert.deepEqual(r.derived, {
      workerPublicUrl: "https://factory-example-app.example-sub.workers.dev",
      d1DatabaseId: ID,
    });
    assert.deepEqual(r.masks, [
      "factory-example-app.example-sub.workers.dev",
      "example-sub.workers.dev",
      ID,
    ]);
    assert.deepEqual(r.errors, []);

    const only = fake({ d1: ok([{ name: "d", uuid: ID }]) });
    await lookup({ accountId: ACCOUNT, databaseName: "d" }, only.get);
    assert.deepEqual(only.asked, [`/accounts/${ACCOUNT}/d1/database?name=d`]);
  });

  it("引けなければ、値を作らずに、置く名前を添えた理由を返す", async () => {
    const api = fake({ subdomain: { status: 404, body: undefined }, d1: ok([]) });
    const r = await lookup(
      { accountId: ACCOUNT, workerName: "factory-example-app", databaseName: "d" },
      api.get,
    );
    assert.deepEqual(r.derived, {});
    assert.deepEqual(r.masks, []);
    assert.equal(r.errors.length, 2);
    assert.match(
      r.errors[0] ?? "",
      /Worker の URL を組み立てられない.*WORKER_VAR_WORKER_PUBLIC_URL を置く/u,
    );
    assert.match(r.errors[1] ?? "", /D1 の ID を名前.*から引けない.*D1_DATABASE_ID を置く/u);
  });
});

describe("derive", () => {
  const wanted = { accountId: ACCOUNT, workerName: "factory-example-app", databaseName: "d" };
  /** GitHub Actions の中として流し、標準出力の行とまとめを返す */
  const run = async (t: TestContext, answers: Parameters<typeof fake>[0], actions = "true") => {
    const summary = join(mkdtempSync(join(tmpdir(), "deploy-lookups-")), "summary.md");
    const before = { ...process.env };
    process.env["GITHUB_ACTIONS"] = actions;
    process.env["GITHUB_STEP_SUMMARY"] = summary;
    const log = t.mock.method(console, "log", () => {});
    const errors: string[] = [];
    try {
      const derived = await derive(wanted, undefined, errors, fake(answers).get);
      const lines = log.mock.calls.map((c) => String(c.arguments[0]));
      let text = "";
      try {
        text = readFileSync(summary, "utf8");
      } catch {
        // 止まらなければ、まとめは書かない
      }
      return { derived, errors, lines, summary: text };
    } finally {
      process.env = before;
      log.mock.restore();
    }
  };

  it("引いた値は、伏せ字の命令だけを出して返す（値そのものは出さない）", async (t) => {
    const r = await run(t, {
      subdomain: ok({ subdomain: "example-sub" }),
      d1: ok([{ name: "d", uuid: ID }]),
    });
    assert.deepEqual(r.lines, [
      "::add-mask::factory-example-app.example-sub.workers.dev",
      "::add-mask::example-sub.workers.dev",
      `::add-mask::${ID}`,
    ]);
    assert.equal(r.derived.workerPublicUrl, "https://factory-example-app.example-sub.workers.dev");
    assert.deepEqual(r.errors, []);
    assert.equal(r.summary, "");
  });

  it("手元（GitHub Actions の外）では、伏せ字の命令を出さない", async (t) => {
    const r = await run(t, { subdomain: ok({ subdomain: "example-sub" }), d1: ok([]) }, "");
    assert.deepEqual(r.lines, []);
  });

  it("引けなければ、理由を誤りとまとめに出す", async (t) => {
    const r = await run(t, { subdomain: { status: 403, body: undefined }, d1: ok([]) });
    assert.deepEqual(r.derived, {});
    assert.equal(r.errors.length, 2);
    assert.match(r.summary, /^## Cloudflare から引く値\n\*\*.*当てずに止めた。\*\*/u);
    for (const e of r.errors) assert.ok(r.summary.includes(`- ${e}\n`));
  });

  it("API トークンが無ければ、読まずに誤りにする", async () => {
    const errors: string[] = [];
    assert.deepEqual(await derive(wanted, "  ", errors), {});
    assert.deepEqual(errors, [
      "CLOUDFLARE_API_TOKEN が無いので、置いていない値を Cloudflare から引けない",
    ]);
  });
});

describe("係の PR の作者の名前（PR を作る App から引く）", () => {
  const app = { appId: "12345", pem: "unused", api: "https://github.invalid" };
  const answering = (answer: Answer) => {
    const asked: string[] = [];
    const get = (path: string): Promise<Answer> => {
      asked.push(path);
      return Promise.resolve(answer);
    };
    return { asked, get };
  };

  it("App の slug に [bot] を付ける", () => {
    assert.deepEqual(prAuthorOf({ status: 200, body: { slug: "example-app" } }), {
      ok: true,
      value: "example-app[bot]",
    });
  });

  it("読めない答えは、理由を返す（値を当てない）", () => {
    assert.match(reasonOf(prAuthorOf({ status: 0, body: undefined })), /届かない/u);
    assert.match(reasonOf(prAuthorOf({ status: 401, body: undefined })), /合わない/u);
    assert.match(reasonOf(prAuthorOf({ status: 500, body: undefined })), /HTTP 500/u);
    assert.match(reasonOf(prAuthorOf({ status: 200, body: { slug: "a b" } })), /読めない/u);
    assert.match(reasonOf(prAuthorOf({ status: 200, body: {} })), /読めない/u);
  });

  it("App が無ければ引かない。あれば GET /app を 1 回読む", async () => {
    const errors: string[] = [];
    assert.equal(await derivePrAuthor(undefined, errors), undefined);
    const { asked, get } = answering({ status: 200, body: { slug: "example-app" } });
    assert.equal(await derivePrAuthor(app, errors, get), "example-app[bot]");
    assert.deepEqual(asked, ["/app"]);
    assert.deepEqual(errors, []);
  });

  it("引けなければ、置く名前を添えて誤りにする", async () => {
    const errors: string[] = [];
    const { get } = answering({ status: 401, body: undefined });
    assert.equal(await derivePrAuthor(app, errors, get), undefined);
    assert.equal(errors.length, 1);
    assert.match(errors[0] ?? "", /WORKER_VAR_ROUTINE_PR_AUTHOR/u);
    const unreadable: string[] = [];
    assert.equal(await derivePrAuthor(app, unreadable), undefined);
    assert.match(unreadable[0] ?? "", /秘密鍵を読めない/u);
  });

  it("JWT は、GitHub が渡す形（PKCS#1）の鍵でも署名でき、改行が 2 字の形でも読む", () => {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = privateKey.export({ type: "pkcs1", format: "pem" });
    const now = Date.UTC(2026, 0, 1);
    for (const key of [pem, pem.replaceAll("\n", String.raw`\n`)]) {
      const jwt = appJwt("12345", key, now) ?? "";
      const [header = "", payload = "", signature = ""] = jwt.split(".");
      assert.deepEqual(JSON.parse(Buffer.from(payload, "base64url").toString()), {
        iat: now / 1000 - 60,
        exp: now / 1000 + 540,
        iss: "12345",
      });
      assert.ok(
        createVerify("RSA-SHA256")
          .update(`${header}.${payload}`)
          .verify(publicKey, Buffer.from(signature, "base64url")),
      );
    }
    assert.equal(appJwt("12345", "not a key", now), undefined);
  });
});
