/** GET /local-ci: push の前のフックが、手元の検査の記録の無い push を断るかを聞く */
import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";

const modeAt = async (repository: string) => {
  const response = await exports.default.fetch(`https://worker.example/r/${repository}/local-ci`);
  return response.ok ? ((await response.json()) as { mode: string }).mode : response.status;
};

const insert = async (settings: string, mode = "live") => {
  const repository = `owner/${crypto.randomUUID()}`;
  await env.DB.prepare(
    "INSERT INTO repositories (repository, mode, settings, updated_at) VALUES (?, ?, ?, 0)",
  )
    .bind(repository, mode, settings)
    .run();
  return repository;
};

const OBSERVE = JSON.stringify({ LOCAL_CI_MODE: "observe" });

afterEach(async () => {
  await env.DB.exec("DELETE FROM repositories");
});

describe("GET /local-ci", () => {
  it.each([
    ["設定が無い", "{}", "off"],
    ["observe", OBSERVE, "observe"],
    ["まだ作っていない on", JSON.stringify({ LOCAL_CI_MODE: "on" }), "off"],
    ["知らない値", JSON.stringify({ LOCAL_CI_MODE: "Observe " }), "off"],
    ["壊れた設定", "{", "off"],
  ])("台帳の設定が %s（%s）なら %s", async (_name, settings, expected) => {
    expect(await modeAt(await insert(settings))).toBe(expected);
  });

  it("止めたリポジトリは off、台帳に無いリポジトリは 404", async () => {
    expect(await modeAt(await insert(OBSERVE, "paused"))).toBe("off");
    expect(await modeAt("owner/unknown")).toBe(404);
  });
});
