/**
 * ラベル付けの追加の指示の編集（src/console/label-instructions-api.ts）
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { labelInstructionsOf } from "../../src/repository/label-instructions.ts";
import {
  call,
  type Call,
  cleanConsole,
  NOW,
  prepareConsole,
  REPOSITORY,
  seed,
  signIn,
} from "./support/console.ts";

const PATH = "/api/accounts/acme/instructions";

type Version = { id: number; instructions: string };
type Shown = { repositories: { repository: string; admin: boolean; versions: Version[] }[] };

const put = (who: Call, instructions: unknown, base = 0, repository = "acme/app") =>
  call(PATH, { ...who, method: "PUT", body: { repository, base, instructions } });
const shown = async (who: Call): Promise<Shown> => (await call(PATH, who)).json();
const versions = async (who: Call) => (await shown(who)).repositories[0]?.versions ?? [];
const used = () => labelInstructionsOf({ DB: env.DB, GITHUB_REPOSITORY: REPOSITORY });

beforeAll(prepareConsole);
beforeEach(seed);
afterEach(async () => {
  await cleanConsole();
  await env.DB.exec("DELETE FROM label_instructions");
});

describe("ラベル付けの指示の編集", () => {
  it("直すたびに版が残り、いちばん新しいものを使う。前の指示に戻せて、空にすると基準だけになる", async () => {
    const boss = await signIn("code-admin");
    expect(await shown(boss)).toEqual({
      repositories: [{ repository: REPOSITORY, admin: true, versions: [] }],
    });
    expect((await put(boss, "  決済は重く見る \n")).status).toBe(200);
    expect(await used()).toBe("決済は重く見る");
    const [first] = await versions(boss);
    expect(first).toMatchObject({ changed_by: "boss", changed_at: NOW });
    expect((await put(boss, "", first?.id)).status).toBe(200);
    expect(await used()).toBe("");
    const [second] = await versions(boss);
    expect((await put(boss, "決済は重く見る", second?.id)).status).toBe(200);
    expect((await versions(boss)).map((version) => version.instructions)).toEqual([
      "決済は重く見る",
      "",
      "決済は重く見る",
    ]);
  });

  it("読んだ後にほかの人が直していたら、上書きしない", async () => {
    const boss = await signIn("code-admin");
    await put(boss, "先に直した");
    expect((await put(boss, "後から直した")).status).toBe(409);
    expect(await used()).toBe("先に直した");
  });

  it("管理しない人は見るだけ。見られないリポジトリ・長すぎる指示は断る", async () => {
    const boss = await signIn("code-admin");
    await put(boss, "指示");
    const member = await signIn("code-a");
    expect((await put(member, "x", 1)).status).toBe(403);
    expect((await shown(member)).repositories[0]?.admin).toBe(false);
    expect((await versions(member)).map((version) => version.instructions)).toEqual(["指示"]);
    expect((await put(boss, "x", 0, "acme/unknown")).status).toBe(400);
    expect((await put(boss, "あ".repeat(8001), 1)).status).toBe(400);
    expect((await put(boss, 1, 1)).status).toBe(400);
    expect(await used()).toBe("指示");
  });

  it("GitHub で見られないリポジトリの指示は、管理する人にも出さず、直させない", async () => {
    await env.DB.exec(
      "INSERT INTO repositories (repository, mode, settings, updated_at) VALUES ('Acme/secret', 'live', '{}', 0)",
    );
    await env.DB.exec(
      "INSERT INTO label_instructions (repository, instructions, changed_by, changed_at) VALUES ('acme/secret', 'hidden', 'x', 0)",
    );
    try {
      const boss = await signIn("code-admin-external");
      expect(JSON.stringify(await shown(boss))).not.toMatch(/secret|hidden/u);
      expect((await put(boss, "x", 1, "acme/secret")).status).toBe(400);
    } finally {
      await env.DB.exec("DELETE FROM repositories WHERE repository = 'Acme/secret'");
    }
  });

  it("表がまだ無い D1 では、編集だけを断り、付けるほうは共通の基準で続ける", async () => {
    const boss = await signIn("code-admin");
    await env.DB.exec("ALTER TABLE label_instructions RENAME TO label_instructions_later");
    try {
      expect((await call(PATH, boss)).status).toBe(503);
      expect((await put(boss, "x")).status).toBe(503);
      expect(await used()).toBe("");
    } finally {
      await env.DB.exec("ALTER TABLE label_instructions_later RENAME TO label_instructions");
    }
  });
});
