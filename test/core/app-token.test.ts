/**
 * GitHub App のトークンを作るための形の決め方。鍵はこの場で作る作り物。
 */
import assert from "node:assert/strict";
import { createPublicKey, createVerify, generateKeyPairSync, webcrypto } from "node:crypto";
import { describe, it } from "node:test";

import {
  accessTokenOf,
  accessTokenRequest,
  readTokenRequest,
  appOwnerOf,
  installationIdOf,
  installationPermissionsOf,
  INSTALLATIONS_PER_PAGE,
  installedAccountsOf,
  jwtOf,
  jwtSigningInput,
  pkcs8Of,
} from "../../src/github/core/app-token.ts";

const NOW = Date.UTC(2026, 0, 1);
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pkcs1 = String(privateKey.export({ type: "pkcs1", format: "pem" }));
const pkcs8 = String(privateKey.export({ type: "pkcs8", format: "pem" }));

const sign = async (der: Uint8Array<ArrayBuffer>, input: string): Promise<Uint8Array> => {
  const key = await webcrypto.subtle.importKey(
    "pkcs8",
    der,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(
    await webcrypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(input)),
  );
};

describe("pkcs8Of", () => {
  it("GitHub が渡す形（PKCS#1）の鍵を包んで、WebCrypto で署名できる", async () => {
    const der = pkcs8Of(pkcs1);
    assert.ok(der !== null);
    const input = jwtSigningInput("12345", NOW);
    const jwt = jwtOf(input, await sign(der, input));
    const [header, payload, signature] = jwt.split(".");
    assert.ok(
      createVerify("RSA-SHA256")
        .update(`${header}.${payload}`)
        .verify(createPublicKey(privateKey), Buffer.from(signature ?? "", "base64url")),
    );
  });

  it("PKCS#8 の鍵はそのまま読み、包んだ PKCS#1 と同じ中身になる", () => {
    assert.deepEqual(pkcs8Of(pkcs8), pkcs8Of(pkcs1));
  });

  it("改行がバックスラッシュと n の 2 字になった鍵も読む", () => {
    assert.deepEqual(pkcs8Of(pkcs1.replaceAll("\n", String.raw`\n`)), pkcs8Of(pkcs1));
  });

  it("鍵でないものは null", () => {
    assert.equal(pkcs8Of(""), null);
    assert.equal(pkcs8Of("ghp_not_a_key"), null);
    const [head = ""] = pkcs1.trim().split("\n");
    const foot = pkcs1.trim().split("\n").at(-1) ?? "";
    const otherFoot = pkcs8.trim().split("\n").at(-1) ?? "";
    assert.equal(pkcs8Of(`${head}\n!!!\n${foot}`), null);
    assert.equal(pkcs8Of(`${head}\nAAAA\n${otherFoot}`), null);
  });
});

describe("jwtSigningInput", () => {
  it("始まりを 1 分戻し、10 分より短い期限にする", () => {
    const [header, payload] = jwtSigningInput("12345", NOW).split(".");
    const decode = (part: string | undefined): unknown =>
      JSON.parse(Buffer.from(part ?? "", "base64url").toString("utf8"));
    assert.deepEqual(decode(header), { alg: "RS256", typ: "JWT" });
    const now = NOW / 1000;
    assert.deepEqual(decode(payload), { iat: now - 60, exp: now + 540, iss: "12345" });
  });
});

describe("答えの読み方", () => {
  it("インストールの ID", () => {
    assert.equal(installationIdOf({ id: 987 }), 987);
    assert.equal(installationIdOf({ id: "987" }), null);
    assert.equal(installationIdOf(undefined), null);
  });

  it("App の持ち主", () => {
    assert.equal(appOwnerOf({ owner: { login: "example-org" } }), "example-org");
    assert.equal(appOwnerOf({ owner: { login: "" } }), null);
    assert.equal(appOwnerOf({ owner: null }), null);
    assert.equal(appOwnerOf(undefined), null);
  });

  it("そのアカウントのインストールの権限（大文字小文字は見ない。入っていない・形が違えば null）", () => {
    const list = [
      { account: { login: "elsewhere" }, permissions: { issues: "read" } },
      { account: { login: "Example-Org" }, permissions: { issues: "write" } },
    ];
    assert.deepEqual(installationPermissionsOf(list, "example-org"), { issues: "write" });
    assert.equal(installationPermissionsOf(list, "nobody"), null);
    assert.equal(installationPermissionsOf([{ account: { login: "nobody" } }], "nobody"), null);
    assert.equal(installationPermissionsOf({ message: "Bad credentials" }, "example-org"), null);
  });

  it("App の入っているアカウント（言い切れない答えは null）", () => {
    const on = (login: string) => ({ account: { login } });
    assert.deepEqual(installedAccountsOf([on("Example-Org")]), new Set(["example-org"]));
    assert.deepEqual(installedAccountsOf([]), new Set());
    assert.equal(installedAccountsOf({ message: "Bad credentials" }), null);
    assert.equal(installedAccountsOf([on("a"), { account: null }]), null);
    const full = Array.from({ length: INSTALLATIONS_PER_PAGE }, (_, i) => on(`a${i}`));
    assert.equal(installedAccountsOf(full), null, "続きがあるかもしれない");
    assert.equal(installedAccountsOf(full.slice(1))?.size, INSTALLATIONS_PER_PAGE - 1);
  });

  it("トークンと期限", () => {
    assert.deepEqual(accessTokenOf({ token: "t", expires_at: "2026-01-01T01:00:00Z" }), {
      token: "t",
      expiresAt: NOW + 3_600_000,
    });
    assert.equal(accessTokenOf({ token: "", expires_at: "2026-01-01T01:00:00Z" }), null);
    assert.equal(accessTokenOf({ token: "t", expires_at: "いつか" }), null);
  });
});

describe("絞ったトークンの頼み方", () => {
  it("1 つのリポジトリ（owner を除いた名前）と、渡した権限だけを頼む", () => {
    assert.deepEqual(accessTokenRequest("example-owner/example-app", { pull_requests: "write" }), {
      repositories: ["example-app"],
      permissions: { pull_requests: "write" },
    });
  });
});

describe("読むトークンの頼み方", () => {
  it("App に入っている権限のうち読むものだけを、read で頼む（書き込みの権限を持ち込まない）", () => {
    const installation = {
      id: 42,
      permissions: {
        checks: "read",
        contents: "write",
        issues: "write",
        metadata: "read",
        pull_requests: "write",
        workflows: "write",
      },
    };
    assert.deepEqual(readTokenRequest("example-owner/example-app", installation), {
      repositories: ["example-app"],
      permissions: {
        checks: "read",
        contents: "read",
        issues: "read",
        metadata: "read",
        pull_requests: "read",
      },
    });
  });

  it("Webhooks の read が入っていれば、それも頼む", () => {
    assert.deepEqual(
      readTokenRequest("example-owner/example-app", { permissions: { repository_hooks: "read" } })
        ?.permissions,
      { repository_hooks: "read" },
    );
  });

  it("permissions を読めない・読むものが 1 つも無いときは、絞らない", () => {
    assert.equal(readTokenRequest("example-owner/example-app", { id: 42 }), undefined);
    assert.equal(readTokenRequest("example-owner/example-app", null), undefined);
    assert.equal(
      readTokenRequest("example-owner/example-app", { permissions: { workflows: "write" } }),
      undefined,
    );
  });
});
