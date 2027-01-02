/** GET /installed: プラグインが、オーケストレーターの入っていないリポジトリで何もしないために聞く */
import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";

const ask = (path: string) => exports.default.fetch(`https://worker.example${path}`);

const insert = (repository: string, mode: string, settings = "{}") =>
  env.DB.prepare(
    "INSERT INTO repositories (repository, mode, settings, updated_at) VALUES (?, ?, ?, 0)",
  )
    .bind(repository, mode, settings)
    .run();

afterEach(async () => {
  await env.DB.exec("DELETE FROM repositories");
});

describe("GET /installed", () => {
  it.each([
    ["shadow", true],
    ["live", true],
    ["paused", false],
  ])("台帳の行が %s なら、installed は %s", async (mode, installed) => {
    const repository = `owner/${crypto.randomUUID()}`;
    await insert(repository, mode);
    const response = await ask(`/r/${repository}/installed`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ installed, handover: "on" });
  });

  it.each([
    ["live", '{"HANDOVER_MODE":"off"}', { installed: true, handover: "off" }],
    ["paused", '{"HANDOVER_MODE":"off"}', { installed: false, handover: "off" }],
    ["live", '{"HANDOVER_MODE":"unknown"}', { installed: true, handover: "on" }],
    ["live", "[]", { installed: true, handover: "on" }],
  ])("台帳の行が %s で設定が %s なら、%o と答える", async (mode, settings, answer) => {
    const repository = `owner/${crypto.randomUUID()}`;
    await insert(repository, mode, settings);
    expect(await (await ask(`/r/${repository}/installed`)).json()).toEqual(answer);
  });

  it("台帳に無いリポジトリは 404、環境変数のリポジトリは入っている", async () => {
    expect((await ask("/r/owner/unknown/installed")).status).toBe(404);
    const own = await ask(`/r/${env.GITHUB_REPOSITORY}/installed`);
    expect(await own.json()).toEqual({ installed: true, handover: "on" });
  });
});
