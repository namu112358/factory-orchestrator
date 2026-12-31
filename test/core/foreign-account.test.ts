/**
 * App の出来事が、よそのアカウントのものか（src/ingest/core/foreign-account.ts）
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { isAppDelivery, isForeign, ownerOf } from "../../src/ingest/core/foreign-account.ts";

describe("isForeign", () => {
  it("環境変数の持ち主とも App の持ち主とも違うときだけ、よそ（大文字と小文字は区別しない）", () => {
    const owners = { env: "Env-Owner", app: "App-Owner" };
    assert.equal(isForeign("env-OWNER/a", owners), false);
    assert.equal(isForeign("app-OWNER/a", owners), false);
    assert.equal(isForeign("stranger/a", owners), true);
    assert.equal(isForeign("app-owner-2/a", owners), true);
  });

  it("App の持ち主が分からなければ、環境変数の持ち主のものだけを決められる", () => {
    assert.equal(isForeign("env-owner/a", { env: "env-owner", app: null }), false);
    assert.equal(isForeign("stranger/a", { env: "env-owner", app: null }), null);
    assert.equal(isForeign("stranger/a", { env: "", app: null }), null);
    assert.equal(isForeign("/a", { env: "", app: null }), null, "空どうしを同じとしない");
  });
});

describe("出来事の読み方", () => {
  it("リポジトリの持ち主", () => {
    assert.equal(ownerOf(" Owner/name "), "owner");
    assert.equal(ownerOf(""), "");
  });

  it("本文に installation があれば、App の Webhook の出来事", () => {
    assert.equal(isAppDelivery({ installation: { id: 1 } }), true);
    assert.equal(isAppDelivery({ installation: null }), false);
    assert.equal(isAppDelivery({ repository: {} }), false);
    assert.equal(isAppDelivery(null), false);
  });
});
