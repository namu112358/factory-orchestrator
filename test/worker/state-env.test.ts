/**
 * GET /state の missingEnv（Worker が読む秘密の値・変数のうち、値の入っていない名前）
 */
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { byCodeUnit } from "../../src/flow/core/order.ts";
import { handleState } from "../../src/telemetry/state.ts";

const getState = (key: string | null) =>
  exports.default.fetch("https://worker.example/state", {
    headers: key === null ? {} : { authorization: `Bearer ${key}` },
  });

/** テストの環境（vitest.config.ts）で入れている秘密の値 */
const SECRET_NAMES = [
  "GITHUB_WEBHOOK_SECRET",
  "SIGNAL_KEY",
  "STATE_READ_KEY",
  "ROUTINE_FIRE_TOKEN",
  "ROUTINE_CLAIM_KEY",
  "GITHUB_WRITE_TOKEN",
] as const;

describe("GET /state の missingEnv", () => {
  it("鍵が合えば missingEnv があり、テストの環境で入れていない名前が出る", async () => {
    const response = await getState(env.STATE_READ_KEY);
    expect(response.status).toBe(200);
    const body = await response.json<{ missingEnv: { required: string[]; optional: string[] } }>();
    expect(body.missingEnv.required, "必ず要る秘密の値は、テストの環境で全部入っている").toEqual(
      [],
    );
    // テストの環境では入れていない（vitest.config.ts の miniflare.bindings に無い）
    expect(body.missingEnv.optional).toContain("GITHUB_READ_TOKEN");
    expect(body.missingEnv.optional).toContain("SLACK_BOT_TOKEN");
    expect(body.missingEnv.optional).toContain("OTLP_KEY");
    // 入れている名前は出ない
    expect(body.missingEnv.optional).not.toContain("GITHUB_REPOSITORY");
    expect(body.missingEnv.optional).not.toContain("ROUTINE_FIRE_URL");
    expect(body.missingEnv.optional, "名前の順").toEqual(
      [...body.missingEnv.optional].sort(byCodeUnit),
    );
  });

  it("required が足りない・空の文字列なら、その名前が required に出る（GitHub に書く資格は、App の名前で出る）", async () => {
    const response = await handleState(
      new Request("https://worker.example/state", {
        headers: { authorization: `Bearer ${env.STATE_READ_KEY}` },
      }),
      { ...env, GITHUB_WRITE_TOKEN: "", ROUTINE_CLAIM_KEY: undefined } as unknown as Env,
    );
    expect(response.status).toBe(200);
    const body = await response.json<{ missingEnv: { required: string[] } }>();
    expect(body.missingEnv.required).toEqual([
      "GITHUB_APP_ID",
      "GITHUB_APP_PRIVATE_KEY",
      "ROUTINE_CLAIM_KEY",
    ]);
  });

  it("既定の口（URL とトークン）が無くても、required には出ない（optional に出る）", async () => {
    const response = await handleState(
      new Request("https://worker.example/state", {
        headers: { authorization: `Bearer ${env.STATE_READ_KEY}` },
      }),
      { ...env, ROUTINE_FIRE_URL: "", ROUTINE_FIRE_TOKEN: undefined } as unknown as Env,
    );
    const body = await response.json<{ missingEnv: { required: string[]; optional: string[] } }>();
    expect(body.missingEnv.required).toEqual([]);
    expect(body.missingEnv.optional).toEqual(
      expect.arrayContaining(["ROUTINE_FIRE_TOKEN", "ROUTINE_FIRE_URL"]),
    );
  });

  it("答えの本文に、秘密の値の値が入らない", async () => {
    const response = await getState(env.STATE_READ_KEY);
    expect(response.status).toBe(200);
    const text = await response.text();
    for (const name of SECRET_NAMES) {
      const value = (env as typeof env & { GITHUB_WRITE_TOKEN?: string })[name] ?? "";
      expect(value !== "", `${name} が入っている`).toBe(true);
      expect(text.includes(value), `${name} の値が本文に無い`).toBe(false);
    }
    expect(text.includes("test-probe-token"), "人ごとの口のトークンが本文に無い").toBe(false);
  });

  it("鍵が無い・合わなければ 401 で、missingEnv を返さない", async () => {
    for (const key of ["wrong-key", "", null]) {
      const response = await getState(key);
      expect(response.status, `鍵 ${key} で 401`).toBe(401);
      expect(await response.text()).not.toContain("missingEnv");
    }
  });
});
