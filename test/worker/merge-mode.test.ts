/**
 * 「レビューする対象」を、管理画面で選ぶ（src/console/merge-mode-api.ts）
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { readAutoStage } from "../../src/repository/auto-stage.ts";
import { scopeFor } from "../../src/repository/scope.ts";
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

const PATH = "/api/accounts/acme/merge";
const TABLE = "review_target_changes";
const LIMITS = "auto_start_changes";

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
const changes = async (table = TABLE) =>
  (
    await env.DB.prepare(
      `SELECT repository, from_value, to_value, changed_by, changed_at FROM ${table} ORDER BY id`,
    ).all()
  ).results;

type Asked = {
  shown?: unknown;
  checked?: boolean;
  repository?: string;
  perDay?: unknown;
  shownPerDay?: number | null;
};
const put = (who: Call, target: unknown, asked: Asked = {}) => {
  const { shown = null, checked = true, repository = "acme/app" } = asked;
  const capped = target === "high-risk" || target === "irreversible";
  const { perDay = capped ? 20 : null, shownPerDay = null } = asked;
  const body = {
    repository,
    target,
    shown,
    limits_checked: checked,
    per_day: perDay,
    shown_per_day: shownPerDay,
  };
  return call(PATH, { ...who, method: "PUT", body });
};
const listed = async (who: Call) => {
  const body = await (await call(PATH, who)).json<{ repositories: unknown[] }>();
  return body.repositories[0];
};

beforeAll(prepareConsole);
beforeEach(seed);
afterEach(async () => {
  await cleanConsole();
  for (const table of [TABLE, LIMITS, "merge_mode_changes", "costs_capped_changes"]) {
    await env.DB.exec(`DELETE FROM ${table}`);
  }
});

describe("レビューする対象を選ぶ", () => {
  it.each(["all", "behavior", "high-risk", "irreversible"])(
    "%s を、ほかの設定を残して台帳に書く",
    async (target) => {
      await settle('{"BASE_BRANCH":"develop"}');
      const boss = await signIn("code-admin");
      expect(await (await put(boss, target)).json()).toEqual({ changed: true, target });
      expect(JSON.parse((await settings()) ?? "")).toEqual({
        BASE_BRANCH: "develop",
        MERGE_MODE: target,
        ...(["high-risk", "irreversible"].includes(target) && { AUTO_START_PER_DAY: "20" }),
      });
    },
  );

  it("だれが、いつ、何から何へ変えたかを残し、送り直しは記録を増やさない", async () => {
    await settle('{"MERGE_MODE":"hotl"}');
    const boss = await signIn("code-admin");
    const row = { repository: REPOSITORY, admin: true };
    expect(await listed(boss)).toEqual({
      ...row,
      value: "hotl",
      target: "high-risk",
      costs_wait: true,
      per_day: null,
      auto_start: "standard",
      unread: false,
      changed_by: null,
      changed_at: null,
    });
    expect((await put(boss, "high-risk", { shown: "hotl" })).status).toBe(200);
    expect(await (await put(boss, "high-risk", { shown: "hotl" })).json(), "送り直し").toEqual({
      changed: false,
      target: "high-risk",
    });
    const back = { shown: "high-risk", shownPerDay: 20, checked: false };
    expect((await put(boss, "all", back)).status).toBe(200);

    const by = { repository: REPOSITORY, changed_by: "boss", changed_at: NOW };
    expect(await changes()).toEqual([
      { ...by, from_value: "hotl", to_value: "high-risk" },
      { ...by, from_value: "high-risk", to_value: "all" },
    ]);
    expect(await listed(boss)).toMatchObject({ value: "all", changed_by: "boss", changed_at: NOW });
  });

  it("画面に出ていた値と今の値が違えば、書かずに断る", async () => {
    const boss = await signIn("code-admin");
    expect((await put(boss, "behavior", { shown: "hitl" })).status).toBe(409);
    expect(await settings()).toBe("{}");
    expect(await changes()).toEqual([]);
  });

  it("支払い先の確かめが無ければ、確認の少ない段にしない。確認が増える側へは確かめずに戻せる", async () => {
    const boss = await signIn("code-admin");
    for (const target of ["high-risk", "irreversible"]) {
      expect((await put(boss, target, { checked: false })).status, target).toBe(400);
    }
    expect(await settings()).toBe("{}");
    expect(await changes()).toEqual([]);

    await settle('{"MERGE_MODE":"irreversible"}');
    const back = { shown: "irreversible", checked: false, perDay: null };
    expect((await put(boss, "high-risk", back)).status).toBe(200);
  });

  it("最後に変えた人は、前の記録も合わせて、いちばん新しいものを出す", async () => {
    const boss = await signIn("code-admin");
    const old = (table: string, columns: string, to: string, at: number) =>
      env.DB.prepare(
        `INSERT INTO ${table} (repository, ${columns}, changed_by, changed_at) VALUES (?, ?, ?, ?)`,
      )
        .bind(REPOSITORY, to, table, at)
        .run();
    await old("merge_mode_changes", "to_mode", "hotl", NOW - 2);
    expect(await listed(boss)).toMatchObject({ changed_by: "merge_mode_changes" });
    await old("costs_capped_changes", "to_on", "1", NOW - 1);
    expect(await listed(boss)).toMatchObject({ changed_by: "costs_capped_changes" });
    await put(boss, "behavior");
    expect(await listed(boss)).toMatchObject({ changed_by: "boss", changed_at: NOW });
  });
});

describe("1 日に自動で始める数の上限", () => {
  const HIGH = { shown: "high-risk" };
  /** 本体の Worker が、今の台帳から読む段階。Worker 全体に置いた値では広がらないことも一緒に見る */
  const stage = async () => {
    const shared = { PLAN_AUTO_PICK_PER_DAY: "9", AUTO_START_PER_DAY: "9" };
    return readAutoStage((await scopeFor({ ...env, ...shared }, REPOSITORY))!);
  };

  it("もう「高危険度のみ」のリポジトリは、上限だけを入れるまで標準のまま。確認が増える段に戻すと標準になる", async () => {
    await settle('{"MERGE_MODE":"high-risk","BASE_BRANCH":"develop"}');
    const boss = await signIn("code-admin");
    expect(await stage()).toBe("standard");
    expect(await listed(boss)).toMatchObject({ per_day: null, auto_start: "standard" });

    expect(await (await put(boss, "high-risk", HIGH)).json()).toEqual({
      changed: true,
      target: "high-risk",
    });
    expect(await stage()).toBe("wide");
    expect(await listed(boss)).toMatchObject({
      per_day: 20,
      auto_start: "wide",
      changed_by: "boss",
      changed_at: NOW,
    });
    expect(await changes(), "段の記録には混ぜない").toEqual([]);

    const back = { ...HIGH, shownPerDay: 20, checked: false };
    expect((await put(boss, "behavior", back)).status).toBe(200);
    expect(await stage()).toBe("standard");
    expect(await listed(boss), "次に選ぶときの初めの値に残す").toMatchObject({ per_day: 20 });
  });

  it("だれが、いつ、いくつからいくつに変えたかを残し、送り直しでは増えない。減らすのは確かめずに通す", async () => {
    await settle('{"MERGE_MODE":"behavior"}');
    const boss = await signIn("code-admin");
    const first = { shown: "behavior" };
    expect((await put(boss, "high-risk", first)).status).toBe(200);
    expect(await (await put(boss, "high-risk", first)).json(), "送り直し").toMatchObject({
      changed: false,
    });
    const fewer = { ...HIGH, perDay: 3, shownPerDay: 20, checked: false };
    expect((await put(boss, "high-risk", fewer)).status).toBe(200);
    const more = { ...HIGH, perDay: 4, shownPerDay: 3, checked: false };
    expect((await put(boss, "high-risk", more)).status, "増やすのに確かめていない").toBe(400);

    const by = { repository: REPOSITORY, changed_by: "boss", changed_at: NOW };
    expect(await changes(LIMITS)).toEqual([
      { ...by, from_value: null, to_value: 20 },
      { ...by, from_value: 20, to_value: 3 },
    ]);
    expect(await changes()).toEqual([{ ...by, from_value: "behavior", to_value: "high-risk" }]);
  });

  it("画面に出ていた上限と今の上限が違うとき・空や 0 や小数のときは、書かずに断る", async () => {
    const before = '{"MERGE_MODE":"high-risk","AUTO_START_PER_DAY":"5"}';
    await settle(before);
    const boss = await signIn("code-admin");
    expect((await put(boss, "high-risk", HIGH)).status).toBe(409);
    expect((await put(boss, "irreversible", HIGH)).status).toBe(409);
    for (const perDay of ["", 0, -1, 1.5, "20"]) {
      const asked = { ...HIGH, perDay, shownPerDay: 5 };
      expect((await put(boss, "high-risk", asked)).status, String(perDay)).toBe(400);
    }
    expect(await settings()).toBe(before);
    expect(await changes(LIMITS)).toEqual([]);
  });
});

describe("レビューする対象の API が断るとき", () => {
  it("管理しない人・形の合わない要求・見ていないリポジトリ・壊れた設定は断り、記録も残さない", async () => {
    const member = await signIn("code-a");
    expect((await put(member, "all")).status).toBe(403);
    expect(await listed(member)).toMatchObject({ admin: false });
    const boss = await signIn("code-admin");
    expect((await put(boss, "hotl")).status, "前の値").toBe(400);
    expect((await put(boss, "all", { repository: "acme/unknown" })).status).toBe(400);
    expect(await settings()).toBe("{}");
    await settle("[]");
    expect((await put(boss, "all")).status, "設定が壊れている").toBe(409);
    expect(await listed(boss)).toMatchObject({ target: null, unread: true });
    expect(await settings()).toBe("[]");
    expect(await changes()).toEqual([]);
  });

  it.each([TABLE, LIMITS])(
    "記録の表 %s がまだ無い D1 では、理由を出して閉じ、設定も変えない",
    async (table) => {
      const boss = await signIn("code-admin");
      await env.DB.exec(`ALTER TABLE ${table} RENAME TO ${table}_later`);
      try {
        expect((await call(PATH, boss)).status).toBe(503);
        expect((await put(boss, "high-risk")).status).toBe(503);
        expect(await settings()).toBe("{}");
      } finally {
        await env.DB.exec(`ALTER TABLE ${table}_later RENAME TO ${table}`);
      }
    },
  );
});
