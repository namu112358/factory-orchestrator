/**
 * 人ごとの起動の口と枠の設定（Issue #125。core/ports.ts）。URL・トークン・ログイン名はすべて作り物。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  choosePort,
  DEFAULT_LIMITS,
  DEFAULT_PORT,
  parseLimits,
  parsePorts,
  portOf,
  personPort,
} from "../../src/core/ports.ts";

const URL_A = "https://fire-a.invalid/v1/claude_code/routines/trig_a/fire";
const URL_B = "https://fire-b.invalid/v1/claude_code/routines/trig_b/fire";

describe("parsePorts（ROUTINE_FIRE_PORTS）", () => {
  it("空・無しなら口は無い", () => {
    assert.equal(parsePorts(undefined).ports.size, 0);
    assert.equal(parsePorts("  ").ports.size, 0);
    assert.deepEqual(parsePorts("").problems, []);
  });

  it("ログイン名 → URL とトークン。ログイン名は小文字にそろえる", () => {
    const { ports, problems } = parsePorts(
      JSON.stringify({
        "Dev-A": { url: URL_A, token: "tok-a" },
        "dev-b": { url: URL_B, token: "tok-b" },
      }),
    );
    assert.deepEqual(problems, []);
    assert.deepEqual(
      [...ports.entries()],
      [
        ["dev-a", { url: URL_A, token: "tok-a" }],
        ["dev-b", { url: URL_B, token: "tok-b" }],
      ],
    );
  });

  it("読めない・形の合わない行は使わず、理由を残す（理由に名前も値も入れない）", () => {
    assert.deepEqual(parsePorts("{").problems, ["ROUTINE_FIRE_PORTS が JSON として読めません"]);
    assert.deepEqual(parsePorts("[]").problems, [
      "ROUTINE_FIRE_PORTS がオブジェクトではありません",
    ]);
    const { ports, problems } = parsePorts(
      JSON.stringify({
        "dev-a": { url: URL_A, token: "tok-a" },
        "bot[bot]": { url: URL_B, token: "tok-x" },
        "dev-c": { url: "http://plain.invalid/fire", token: "tok-c" },
        "dev-d": { url: URL_B, token: "" },
        "dev-e": "secret-like",
        "DEV-A": { url: URL_B, token: "tok-dup" },
      }),
    );
    assert.deepEqual([...ports.keys()], ["dev-a"]);
    assert.equal(ports.get("dev-a")?.token, "tok-a", "同じ人の後の行は捨てる");
    assert.equal(problems.length, 5);
    for (const p of problems) assert.doesNotMatch(p, /dev-|tok-|invalid|secret/);
  });
});

describe("choosePort・portOf（起動の口を決める）", () => {
  const logins = new Set(["dev-a"]);

  it("登録のある人はその人の口、無い人・持ち主が分からないときは既定の口", () => {
    assert.equal(choosePort("Dev-A", logins, true), "login:dev-a");
    assert.equal(choosePort("dev-b", logins, true), DEFAULT_PORT);
    assert.equal(choosePort(null, logins, true), DEFAULT_PORT);
  });

  it("既定の口も無ければ null（起動せずに人の番にする）", () => {
    assert.equal(choosePort("dev-b", logins, false), null);
    assert.equal(choosePort(null, new Set(), false), null);
    assert.equal(choosePort("dev-a", logins, false), "login:dev-a");
  });

  it("口の名前から URL とトークンを引く", () => {
    const { ports } = parsePorts(JSON.stringify({ "dev-a": { url: URL_A, token: "tok-a" } }));
    const fallback = { url: URL_B, token: "tok-default" };
    assert.deepEqual(portOf(personPort("dev-a"), ports, fallback), { url: URL_A, token: "tok-a" });
    assert.deepEqual(portOf(DEFAULT_PORT, ports, fallback), { url: URL_B, token: "tok-default" });
    assert.equal(portOf(DEFAULT_PORT, ports, { url: URL_B }), null);
    assert.equal(portOf(personPort("dev-b"), ports, fallback), null);
    assert.equal(portOf("other", ports, fallback), null);
  });
});

describe("parseLimits（枠の設定）", () => {
  it("無ければ、人ごとに 3・全体は上限無し", () => {
    assert.deepEqual(parseLimits({}), { limits: DEFAULT_LIMITS, problems: [] });
    assert.deepEqual(DEFAULT_LIMITS, { perOwner: 3, total: null });
  });

  it("1 以上の整数だけを使い、合わない値は既定にする", () => {
    assert.deepEqual(parseLimits({ WIP_LIMIT_PER_OWNER: "2", WIP_LIMIT_TOTAL: " 3 " }).limits, {
      perOwner: 2,
      total: 3,
    });
    const bad = parseLimits({ WIP_LIMIT_PER_OWNER: "0", WIP_LIMIT_TOTAL: "-1" });
    assert.deepEqual(bad.limits, DEFAULT_LIMITS);
    assert.equal(bad.problems.length, 2);
  });
});
