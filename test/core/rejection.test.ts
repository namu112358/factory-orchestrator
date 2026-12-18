import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  isRejection,
  keyKindOf,
  keyReason,
  methodOf,
  minuteOf,
  portOf,
  REJECTION_BUCKET_MS,
  rejectionKey,
} from "../../src/ingest/core/rejection.ts";

const T = Date.UTC(2026, 11, 15, 1, 0, 0);
const hasOnly =
  (...names: string[]) =>
  (name: string) =>
    names.includes(name);

describe("portOf", () => {
  it("決まった口の名前に丸め、知らないパスは other", () => {
    assert.equal(portOf("/github"), "github");
    assert.equal(portOf("/signal"), "signal");
    assert.equal(portOf("/claim"), "claim");
    assert.equal(portOf("/done"), "done");
    assert.equal(portOf("/state"), "state");
    assert.equal(portOf("/otlp/v1/logs"), "otlp-logs");
    assert.equal(portOf("/otlp/v1/metrics"), "otlp-metrics");
    assert.equal(portOf("/otlp/v1/traces"), "otlp-traces");
    for (const p of [
      "/",
      "/health",
      "/claim/",
      "/CLAIM",
      "/otlp/v1/traces/",
      "/otlp/v2/traces",
      "/constructor",
      "/__proto__",
    ]) {
      assert.equal(portOf(p), "other", p);
    }
  });
});

describe("methodOf", () => {
  it("決まったメソッドは大文字で、ほかは OTHER", () => {
    assert.equal(methodOf("POST"), "POST");
    assert.equal(methodOf("get"), "GET");
    assert.equal(methodOf("PROPFIND"), "OTHER");
    assert.equal(methodOf("秘密"), "OTHER");
  });
});

describe("keyKindOf", () => {
  it("口の専用のヘッダがあれば header。無ければ Authorization の種類", () => {
    assert.equal(keyKindOf("claim", hasOnly("x-factory-claim-key"), "Bearer x"), "header");
    assert.equal(keyKindOf("claim", hasOnly(), "Bearer x"), "bearer");
    assert.equal(keyKindOf("claim", hasOnly(), "Basic x"), "authorization-other");
    assert.equal(keyKindOf("claim", hasOnly(), null), "none");
    assert.equal(keyKindOf("signal", hasOnly("x-factory-signal-key"), null), "header");
    assert.equal(keyKindOf("done", hasOnly("x-factory-done-token"), null), "header");
  });

  it("専用のヘッダの無い口（/state・OTLP・知らない口）は Authorization だけを見る", () => {
    assert.equal(keyKindOf("state", hasOnly("x-factory-claim-key"), null), "none");
    assert.equal(keyKindOf("otlp-logs", hasOnly(), "Bearer x"), "bearer");
    assert.equal(keyKindOf("other", hasOnly("x-factory-claim-key"), null), "none");
  });

  it("GitHub は署名のヘッダだけを見る", () => {
    assert.equal(keyKindOf("github", hasOnly("x-hub-signature-256"), null), "signature");
    assert.equal(keyKindOf("github", hasOnly(), "Bearer x"), "none");
  });
});

describe("minuteOf・isRejection", () => {
  it("1 分の始まりに丸める", () => {
    assert.equal(minuteOf(T), T);
    assert.equal(minuteOf(T + REJECTION_BUCKET_MS - 1), T);
    assert.equal(minuteOf(T + REJECTION_BUCKET_MS), T + REJECTION_BUCKET_MS);
  });

  it("4xx だけを断ったとみなす", () => {
    assert.equal(isRejection(200), false);
    assert.equal(isRejection(399), false);
    assert.equal(isRejection(400), true);
    assert.equal(isRejection(499), true);
    assert.equal(isRejection(500), false);
    assert.equal(isRejection(503), false);
  });
});

describe("keyReason", () => {
  it("置かれていない・無い・違う・合う", () => {
    assert.equal(keyReason(undefined, "x", false), "not-configured");
    assert.equal(keyReason("", null, false), "not-configured");
    assert.equal(keyReason("k", null, false), "no-key");
    assert.equal(keyReason("k", "x", false), "bad-key");
    assert.equal(keyReason("k", "k", true), null);
  });
});

describe("rejectionKey", () => {
  it("理由の印が無ければ unknown。値は鍵に入らない", () => {
    const key = rejectionKey({
      pathname: "/claim",
      method: "post",
      status: 401,
      reason: null,
      has: hasOnly(),
      authorization: "Bearer 秘密の鍵",
      at: T + 1234,
    });
    assert.deepEqual(key, {
      minute: T,
      port: "claim",
      method: "POST",
      status: 401,
      reason: "unknown",
      keyKind: "bearer",
    });
    assert.ok(!JSON.stringify(key).includes("秘密"));
  });
});
