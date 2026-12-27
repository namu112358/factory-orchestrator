/**
 * 見立てのラベルを GitHub に付けるかの切り替え（src/console/label-write-api.ts）
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { scopeFor } from "../../src/repository/scope.ts";
import {
  arrive,
  call,
  type Call,
  cleanConsole,
  consoleEnv,
  NOW,
  prepareConsole,
  REPOSITORY,
  seed,
  signIn,
} from "./support/console.ts";

const LABELS = "/api/accounts/acme/labels";

const settle = (settings: string) =>
  env.DB.prepare("UPDATE repositories SET settings = ? WHERE repository = ?")
    .bind(settings, REPOSITORY)
    .run();
const settings = async () =>
  (
    await env.DB.prepare("SELECT settings FROM repositories WHERE repository = ?")
      .bind(REPOSITORY)
      .first<{ settings: string }>()
  )?.settings;
const changes = async () =>
  (
    await env.DB.prepare(
      "SELECT repository, from_write, to_write, changed_by, changed_at FROM label_write_changes ORDER BY id",
    ).all()
  ).results;
const put = (who: Call, write: unknown, repository = "acme/app") =>
  call(LABELS, { ...who, method: "PUT", body: { repository, write } });
const shown = async (who: Call) => (await call(LABELS, who)).json();

beforeAll(prepareConsole);
beforeEach(seed);
afterEach(async () => {
  await cleanConsole();
  await env.DB.exec("DELETE FROM label_write_changes");
  await env.DB.exec("DELETE FROM label_model_changes");
  await env.DB.exec("DELETE FROM github_events");
  await env.DB.exec("DELETE FROM issue_snapshots");
});

describe("Pullfrog が入っているか", () => {
  const pullfrog = async () => {
    const { repositories } = (await shown(await signIn("code-admin"))) as {
      repositories: { pullfrog: unknown }[];
    };
    return repositories[0]?.pullfrog;
  };
  const NONE = { found: false, labeled_at: null };
  const FOUND = { found: true, labeled_at: null };
  let deliveries = 0;
  const labeled = (issue: number, sender: string, at: number, repository = REPOSITORY) =>
    env.DB.prepare(
      `INSERT INTO github_events (delivery_id, event, action, issue, label, sender, received_at, repository)
       VALUES (?, 'issues', 'labeled', ?, 'risk:low', ?, ?, ?)`,
    )
      .bind(`d${(deliveries += 1)}`, issue, sender, at, repository)
      .run();

  it("合否のチェックが無くても、レビューかほかのチェックが届いていれば、入っていると読む", async () => {
    await arrive(["check", "github-actions"]);
    expect(await pullfrog()).toEqual(NONE);
    await env.DB.prepare(
      "INSERT INTO reviews (repository, pr, reviewer, reviewer_kind) VALUES (?, 1, 'pullfrog[bot]', 'pullfrog')",
    )
      .bind(REPOSITORY)
      .run();
    expect(await pullfrog()).toEqual(FOUND);
    await arrive(["Pullfrog", "pullfrog"]);
    expect(await pullfrog()).toEqual(FOUND);
  });

  it("合否のチェックを使わない設定でも、跡があれば入っていると読む", async () => {
    await settle('{"REVIEW_CHECK":"none"}');
    expect(await pullfrog()).toEqual(FOUND);
  });

  it("Issue に付けたラベルは、直近の Issue のものだけを読み、最後の時刻を出す", async () => {
    await arrive();
    await labeled(1, "pullfrog[bot]", 10);
    await labeled(2, "someone", 99);
    await labeled(3, "pullfrog[bot]", 98, "Acme/other");
    expect(await pullfrog()).toEqual({ found: true, labeled_at: 10 });
    await labeled(5, "pullfrog[bot]", 20);
    expect(await pullfrog()).toEqual({ found: true, labeled_at: 20 });
    for (let issue = 6; issue < 26; issue += 1) await labeled(issue, "someone", 50);
    expect(await pullfrog(), "外した後の昔の記録").toEqual(NONE);
  });

  it("台帳と記録で大文字と小文字が違っても読む", async () => {
    await arrive();
    await env.DB.exec(
      "INSERT INTO issue_snapshots (repository, snapshot, read_at) VALUES ('acme/App', '{}', 1)",
    );
    await labeled(1, "pullfrog[bot]", 10, "acme/App");
    expect(await pullfrog()).toEqual({ found: true, labeled_at: 10 });
  });
});

describe("ラベルを付けるかの切り替え", () => {
  it("ほかの設定を残して切り替え、本体の Worker がその値で動き、だれがいつ変えたかを残す", async () => {
    await settle('{"BASE_BRANCH":"develop","ISSUE_LABEL_MODEL":"claude-sonnet-5-6"}');
    const boss = await signIn("code-admin");
    expect(await shown(boss)).toEqual({
      admin: true,
      repositories: [
        {
          repository: REPOSITORY,
          mode: "shadow",
          write: null,
          model: "claude-sonnet-5-6",
          pullfrog: { found: true, labeled_at: null },
          changed_by: null,
          changed_at: null,
        },
      ],
    });

    expect(await (await put(boss, true)).json()).toEqual({ changed: true, write: true });
    expect(await scopeFor(env, REPOSITORY)).toMatchObject({
      BASE_BRANCH: "develop",
      ISSUE_LABEL_MODEL: "claude-sonnet-5-6",
      ISSUE_LABEL_WRITE: "true",
    });
    expect(await (await put(boss, true)).json(), "同じ値").toEqual({ changed: false, write: true });
    expect((await put(boss, false)).status).toBe(200);
    expect(await scopeFor(env, REPOSITORY)).toMatchObject({ ISSUE_LABEL_WRITE: "false" });

    const by = { repository: REPOSITORY, changed_by: "boss", changed_at: NOW };
    expect(await changes()).toEqual([
      { ...by, from_write: null, to_write: 1 },
      { ...by, from_write: 1, to_write: 0 },
    ]);
    expect(await shown(boss)).toMatchObject({
      repositories: [{ write: false, changed_by: "boss", changed_at: NOW }],
    });
  });

  it("管理しない人は見るだけ。見られないリポジトリ・形の合わない要求は断る", async () => {
    const member = await signIn("code-a");
    expect((await put(member, true)).status).toBe(403);
    expect(await shown(member)).toMatchObject({
      admin: false,
      repositories: [{ repository: REPOSITORY }],
    });
    expect((await call(LABELS, await signIn("code-outsider"))).status).toBe(403);
    const boss = await signIn("code-admin");
    expect((await put(boss, "true")).status, "真偽でない値").toBe(400);
    expect((await put(boss, true, "acme/unknown")).status, "台帳に無い").toBe(400);
    expect(await settings()).toBe("{}");
    expect(await changes()).toEqual([]);
  });

  it("GitHub で見られないリポジトリは、管理する人にも出さず、切り替えさせない", async () => {
    await env.DB.exec(
      "INSERT INTO repositories (repository, mode, settings, updated_at) VALUES ('Acme/secret', 'live', '{}', 0)",
    );
    try {
      const boss = await signIn("code-admin-external");
      expect(JSON.stringify(await shown(boss))).not.toContain("secret");
      expect((await put(boss, true, "acme/secret")).status).toBe(400);
    } finally {
      await env.DB.exec("DELETE FROM repositories WHERE repository = 'Acme/secret'");
    }
  });

  it("設定が JSON のオブジェクトでなければ、書き換えずに断る", async () => {
    const boss = await signIn("code-admin");
    for (const broken of ["{", "[]"]) {
      await settle(broken);
      expect((await put(boss, true)).status, broken).toBe(409);
      expect(await settings()).toBe(broken);
    }
    expect(await changes()).toEqual([]);
  });

  it("読んでから書くまでの間に設定が変わったら、書かずに 409 を返す", async () => {
    const boss = await signIn("code-admin");
    const raced = {
      prepare: (query: string) => env.DB.prepare(query),
      batch: async (statements: D1PreparedStatement[]) => {
        await settle('{"BASE_BRANCH":"next"}');
        return env.DB.batch(statements);
      },
    } as unknown as D1Database;
    const answer = await put({ ...boss, env: consoleEnv({ DB: raced }) }, true);
    expect(answer.status).toBe(409);
    expect(await settings()).toBe('{"BASE_BRANCH":"next"}');
    expect(await changes()).toEqual([]);
  });

  it("表がまだ無い D1 では、理由を出して閉じ、設定も変えない", async () => {
    const boss = await signIn("code-admin");
    await env.DB.exec("ALTER TABLE label_write_changes RENAME TO label_write_changes_later");
    try {
      expect((await call(LABELS, boss)).status).toBe(503);
      expect((await put(boss, true)).status).toBe(503);
      expect(await settings()).toBe("{}");
    } finally {
      await env.DB.exec("ALTER TABLE label_write_changes_later RENAME TO label_write_changes");
    }
  });
});

describe("ラベル付けのモデルの選択", () => {
  const choose = (who: Call, model: unknown) =>
    call(LABELS, { ...who, method: "PUT", body: { repository: "acme/app", model } });
  const modelChanges = async () =>
    (
      await env.DB.prepare(
        "SELECT repository, from_model, to_model, changed_by, changed_at FROM label_model_changes ORDER BY id",
      ).all()
    ).results;

  it("ほかの設定を残して選び、本体の Worker がそのモデルで動き、だれがいつ変えたかを残す", async () => {
    await settle('{"ISSUE_LABEL_WRITE":"true"}');
    const boss = await signIn("code-admin");
    expect(await shown(boss)).toMatchObject({ repositories: [{ write: true, model: null }] });
    const [opus, haiku] = ["claude-opus-5-6", "claude-haiku-5-5"];
    expect(await (await choose(boss, opus)).json()).toEqual({ changed: true, model: opus });
    expect(await (await choose(boss, opus)).json()).toEqual({ changed: false, model: opus });
    expect((await choose(boss, haiku)).status).toBe(200);
    expect(await scopeFor(env, REPOSITORY)).toMatchObject({
      ISSUE_LABEL_WRITE: "true",
      ISSUE_LABEL_MODEL: haiku,
    });
    const by = { repository: REPOSITORY, changed_by: "boss", changed_at: NOW };
    expect(await modelChanges()).toEqual([
      { ...by, from_model: null, to_model: opus },
      { ...by, from_model: opus, to_model: haiku },
    ]);
    expect(await changes(), "付けるかの記録には混ぜない").toEqual([]);
  });

  it("管理しない人・一覧に無いモデル・付けるかと一緒に送ったモデルは断る", async () => {
    expect((await choose(await signIn("code-a"), "claude-opus-5-6")).status).toBe(403);
    const boss = await signIn("code-admin");
    for (const model of ["claude-haiku-4-5", "", null]) {
      expect((await choose(boss, model)).status, String(model)).toBe(400);
    }
    const both = { repository: "acme/app", write: true, model: "claude-opus-5-6" };
    expect((await call(LABELS, { ...boss, method: "PUT", body: both })).status).toBe(400);
    expect(await settings()).toBe("{}");
    expect(await modelChanges()).toEqual([]);
  });
});
