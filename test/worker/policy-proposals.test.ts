/**
 * 方針の案のコメントを受け口が D1 に写し、管理画面の API が待っている案として返し、承認するまで（docs/design/console.md の「方針の案」）。
 * 形の読み分けは test/core/proposals.test.ts。ログイン名はどれも作り物
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  call,
  cleanWithHidden,
  HIDDEN,
  NOW,
  prepareConsole,
  REPOSITORY,
  seedWithHidden,
  signIn,
} from "./support/console.ts";
import { Factory } from "./support/factory.ts";
import { FAKE_REPOSITORY } from "./support/fake-github.ts";
import { MIN } from "./support/inputs.ts";
import { clearRecords, rows } from "./support/records.ts";

const PATH = "/api/accounts/acme/policies";
const T = Date.UTC(2026, 11, 30);
const at = (seconds: number) => new Date(T + seconds * 1000).toISOString();

const textOf = (what: string) =>
  `### 変えてよいこと\n\n${what}\n\n### 含まないこと\n\nなし\n\n### 戻し方\n\n設定を消す`;
const bodyOf = (what: string, issue = 7) =>
  `<!-- routines-metrics:policy-proposal issue=${issue} -->\n${textOf(what)}`;

type Sent = {
  action?: string;
  id?: number;
  issue?: number;
  body?: string;
  from?: string;
  /** 更新の時刻（T からの秒） */
  updated?: number;
  association?: string;
  login?: string;
  repository?: string;
};

async function send(f: Factory, sent: Sent): Promise<void> {
  const given = {
    action: "created",
    id: 1,
    issue: 7,
    body: bodyOf("案 1"),
    updated: 0,
    association: "OWNER",
    login: "someone",
    repository: REPOSITORY,
    ...sent,
  };
  const { status } = await f.webhook({
    event: "issue_comment",
    payload: {
      action: given.action,
      repository: { full_name: given.repository },
      issue: { number: given.issue, labels: [] },
      comment: {
        id: given.id,
        body: given.body,
        author_association: given.association,
        user: { login: given.login, type: "User" },
        created_at: at(0),
        updated_at: at(given.updated),
      },
      ...(given.from === undefined ? {} : { changes: { body: { from: given.from } } }),
      sender: { login: given.login },
    },
  });
  expect(status).toBe(200);
}

type Listed = {
  repository: string;
  admin: boolean;
  proposals: { issue: number; comment_id: number; text: string }[];
};
async function list(code = "code-a"): Promise<Listed[]> {
  const response = await call(PATH, await signIn(code));
  expect(response.status).toBe(200);
  return ((await response.json()) as { repositories: Listed[] }).repositories;
}
/** Acme/app の待っている案（コメントの番号と文） */
const waiting = async () =>
  (await list())
    .find(({ repository }) => repository === REPOSITORY)
    ?.proposals.map(({ comment_id, text }) => [comment_id, text]);

const snapshot = (readAt: number, open: number[]) => {
  const issue = { title: "題", people: [], labels: [], phase: null, wait: null, since: null };
  const rest = { blockedBy: 0, overlapWith: [], linkedHold: null, autoSkip: null };
  const issues = open.map((number) => ({ issue: number, ...issue, ...rest }));
  return env.DB.prepare("INSERT OR REPLACE INTO issue_snapshots VALUES (?, ?, ?)")
    .bind(REPOSITORY, JSON.stringify({ autoRefine: false, issues }), readAt)
    .run();
};

beforeAll(prepareConsole);
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
  await seedWithHidden();
});
afterEach(async () => {
  vi.useRealTimers();
  await cleanWithHidden();
  await env.DB.exec("DELETE FROM issue_snapshots");
});

describe("方針の案の写しと一覧", () => {
  it("書くと出て、編集すると新しい文になり、消すと出なくなる", async () => {
    const f = await Factory.create("live");
    await send(f, {});
    expect(await list()).toEqual([
      {
        repository: REPOSITORY,
        admin: false,
        proposals: [
          { issue: 7, comment_id: 1, text: textOf("案 1"), author: "someone", updated_at: T },
        ],
        approvals: [],
      },
      { repository: HIDDEN, admin: false, proposals: [], approvals: [] },
    ]);
    await send(f, { action: "edited", body: bodyOf("直した案"), updated: 5 });
    expect(await waiting()).toEqual([[1, textOf("直した案")]]);
    await send(f, { action: "deleted", body: bodyOf("直した案"), updated: 5 });
    expect(await waiting()).toEqual([]);
    expect(await rows("SELECT text FROM policy_proposals"), "消えた案の文は残さない").toEqual([
      { text: null },
    ]);
  });

  it("届く順が入れ替わっても、古い文に戻さず、消えた案を戻さない", async () => {
    const f = await Factory.create("live");
    const edited = { action: "edited", body: bodyOf("新しい文"), updated: 0 };
    await send(f, edited);
    await send(f, {});
    expect(await waiting(), "同じ秒の作成が、編集の後に届く").toEqual([[1, textOf("新しい文")]]);
    await send(f, { ...edited, body: bodyOf("もっと新しい文"), updated: 9 });
    await send(f, { ...edited, updated: 5 });
    expect(await waiting()).toEqual([[1, textOf("もっと新しい文")]]);

    await send(f, { action: "deleted", id: 2 });
    await send(f, { ...edited, id: 2, updated: 99 });
    expect(await waiting(), "消えた後に、編集が届く").toEqual([[1, textOf("もっと新しい文")]]);
  });

  it("編集で案の形でなくなったら外し、戻れば出す", async () => {
    const f = await Factory.create("live");
    await send(f, {});
    const cut = { action: "edited", body: "やめました", from: bodyOf("案 1"), updated: 3 };
    await send(f, cut);
    expect(await waiting()).toEqual([]);
    await send(f, { action: "edited", body: bodyOf("案 1"), from: "やめました", updated: 6 });
    expect(await waiting()).toEqual([[1, textOf("案 1")]]);

    await send(f, { ...cut, id: 2 });
    await send(f, { id: 2 });
    expect(await waiting(), "作成が後から届く").toEqual([[1, textOf("案 1")]]);
    await send(f, { action: "edited", body: "ふつうのコメント", id: 3 });
    expect(await rows("SELECT 1 FROM policy_proposals"), "案と関わらない行は足さない").toHaveLength(
      2,
    );
  });

  it("書き込みの権限を確かめられない人の案は出さず、その人が書き直した案も外す", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const f = await Factory.create("live");
    f.github.permissions.set("hidden-member", "write");
    f.github.permissions.set("stranger", "read");
    f.github.permissionFailures.set("unasked", 403);
    const outside = { association: "NONE" };
    await send(f, { ...outside, login: "stranger", id: 3 });
    await send(f, { ...outside, login: "unasked", id: 4 });
    await send(f, { ...outside, login: "stranger", id: 5, action: "deleted" });
    expect(await rows("SELECT 1 FROM policy_proposals")).toEqual([]);
    await send(f, { ...outside, login: "hidden-member", id: 2 });
    expect(await waiting()).toEqual([[2, textOf("案 1")]]);
    const rewritten = { action: "edited", body: bodyOf("権限を外された後"), id: 2, updated: 4 };
    await send(f, { ...outside, ...rewritten, login: "stranger" });
    expect(await waiting()).toEqual([]);
  });

  it("Issue ごとに、コメントの番号がいちばん新しい案だけを出す", async () => {
    const f = await Factory.create("live");
    await send(f, { id: 2, body: bodyOf("案 2") });
    await send(f, { id: 1 });
    await send(f, { id: 1, action: "edited", body: bodyOf("誤字を直した案 1"), updated: 60 });
    await send(f, { id: 3, issue: 8, body: bodyOf("別の Issue", 8) });
    expect(await waiting()).toEqual([
      [2, textOf("案 2")],
      [3, textOf("別の Issue")],
    ]);
    await send(f, { id: 2, action: "deleted", body: bodyOf("案 2") });
    expect((await waiting())?.[0], "前の案が、いちばん新しくなる").toEqual([
      1,
      textOf("誤字を直した案 1"),
    ]);
  });

  it("閉じた Issue の案は出さず、控えが案より古いか読めなければ出す", async () => {
    const f = await Factory.create("live");
    await send(f, {});
    await snapshot(T + MIN, [8]);
    expect(await waiting()).toEqual([]);
    await snapshot(T + MIN, [7]);
    expect(await waiting()).toHaveLength(1);
    await snapshot(T - MIN, [8]);
    expect(await waiting()).toHaveLength(1);
    await env.DB.prepare("UPDATE issue_snapshots SET snapshot = '{}', read_at = ?")
      .bind(T + MIN)
      .run();
    expect(await waiting()).toHaveLength(1);
  });

  it("見られないリポジトリの案は出さず、承認できるのは管理する人だけと返す", async () => {
    const f = await Factory.create("live");
    await send(f, {});
    await send(f, { repository: HIDDEN, id: 2, body: bodyOf("隠れた案") });
    expect((await list()).map(({ proposals }) => proposals.length)).toEqual([1, 1]);
    const external = await list("code-external");
    expect(external).toMatchObject([{ repository: REPOSITORY, admin: false }]);
    expect(JSON.stringify(external)).not.toContain("隠れた案");
    expect((await list("code-lead")).map(({ admin }) => admin)).toEqual([true, false]);
    const put = await call(PATH, { ...(await signIn("code-admin")), method: "PUT", body: {} });
    expect(put.status).toBe(405);
  });

  it("台帳の行を消すと、そのリポジトリの案だけを消す", async () => {
    const f = await Factory.create("live");
    await send(f, {});
    await send(f, { repository: HIDDEN, id: 2 });
    await env.DB.prepare("DELETE FROM repositories WHERE repository = ?").bind(HIDDEN).run();
    expect(await rows("SELECT repository FROM policy_proposals")).toEqual([
      { repository: REPOSITORY },
    ]);
  });

  it("D1 に書けなければオーケストレーターの送り待ちに積み、戻ったら写す", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const f = await Factory.create("live");
    f.workerDbDown = true;
    await send(f, { repository: "owner/repo" });
    f.workerDbDown = false;
    await f.advance(MIN);
    expect(await rows("SELECT repository, text FROM policy_proposals")).toEqual([
      { repository: "owner/repo", text: textOf("案 1") },
    ]);
  });
});

/** GitHub にある今のコメントを、出来事と同じ形で置く */
const place = (f: Factory, { id = 1, body = bodyOf("案 1"), updated = 0, ...sent }: Sent) =>
  f.github.issueComments.set(id, {
    issue: 7,
    body,
    written: {
      author_association: sent.association ?? "OWNER",
      user: { login: sent.login ?? "someone" },
      updated_at: at(updated),
    },
  });
const settle = async (f: Factory, ms = 2 * MIN) => {
  await f.advance(ms);
  await f.pump();
};

describe("方針の案の読み直し", () => {
  it("権限を聞けなかった案は、聞けるようになってから写す", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const f = await Factory.create("live");
    f.github.permissionFailures.set("hidden-member", 503);
    const outside = { repository: FAKE_REPOSITORY, association: "NONE", login: "hidden-member" };
    await send(f, outside);
    place(f, outside);
    await settle(f);
    expect(await rows("SELECT text FROM policy_proposals"), "まだ聞けない").toEqual([]);

    f.github.permissionFailures.delete("hidden-member");
    f.github.permissions.set("hidden-member", "write");
    await settle(f, 30 * MIN);
    expect(await rows("SELECT text FROM policy_proposals")).toEqual([{ text: textOf("案 1") }]);

    const stranger = { ...outside, login: "stranger", id: 2 };
    f.github.permissionFailures.set("stranger", 503);
    await send(f, stranger);
    place(f, stranger);
    f.github.permissionFailures.delete("stranger");
    f.github.permissions.set("stranger", "read");
    await settle(f);
    expect(await rows("SELECT comment_id FROM policy_proposals"), "権限が無いと聞けた").toEqual([
      { comment_id: 1 },
    ]);
  });

  it("同じ秒の編集が逆の順に届いても、GitHub の今の文に合わせ、消えた案は戻さない", async () => {
    const f = await Factory.create("live");
    const edited = { repository: FAKE_REPOSITORY, action: "edited", updated: 5 };
    await send(f, { ...edited, body: bodyOf("後の編集") });
    await send(f, { ...edited, body: bodyOf("前の編集") });
    place(f, { ...edited, body: bodyOf("後の編集") });
    await settle(f);
    expect(await rows("SELECT text FROM policy_proposals")).toEqual([{ text: textOf("後の編集") }]);

    await send(f, { ...edited, body: bodyOf("消す前の編集"), updated: 9 });
    await send(f, { ...edited, action: "deleted", updated: 9 });
    await settle(f);
    expect(await rows("SELECT text FROM policy_proposals")).toEqual([{ text: null }]);
    f.github.issueComments.delete(1);
    await settle(f);
    expect(await rows("SELECT text FROM policy_proposals")).toEqual([{ text: null }]);
  });
});

const DAY = 24 * 60 * MIN;
const PLAN = { repository: REPOSITORY, issue: 7, text: textOf("案 1") };

type Asked = { as?: string; now?: number };
async function ask(method: string, body: unknown, { as = "code-lead", now = NOW }: Asked = {}) {
  const who = await signIn(as, undefined, { now });
  const response = await call(PATH, { ...who, method, body, now });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}
const approve = (over: object = {}, asked?: Asked) => ask("POST", { ...PLAN, ...over }, asked);

/** Acme/app の、待っている案の文と、承認（新しい順。文と、有効か） */
async function listed(now = NOW) {
  const { body } = await ask("GET", undefined, { now });
  const { repositories } = body as {
    repositories: {
      repository: string;
      proposals: { text: string }[];
      approvals: { text: string; active: boolean }[];
    }[];
  };
  const found = repositories.find(({ repository }) => repository === REPOSITORY);
  return {
    waiting: found?.proposals.map(({ text }) => text),
    approvals: found?.approvals.map(({ text, active }) => [text, active]),
  };
}
const stored = () => rows("SELECT * FROM policy_approvals ORDER BY approved_at");

describe("方針の案の承認", () => {
  let f: Factory;
  beforeEach(async () => {
    f = await Factory.create("live");
    await send(f, {});
  });

  it("承認すると、D1 の案の文・押した人・30 日の期限を残し、待っている案から外す", async () => {
    const { status, body } = await approve({ approved_by: "someone-else" });
    expect([status, body]).toEqual([
      200,
      {
        approved: true,
        id: expect.any(String),
        expires_at: NOW + 30 * DAY,
        commented: false,
      },
    ]);
    expect(await stored()).toEqual([
      {
        id: body["id"],
        repository: "acme/app",
        issue: 7,
        text: textOf("案 1"),
        approved_by: "lead",
        approved_at: NOW,
        expires_at: NOW + 30 * DAY,
        revoked_at: null,
        revoked_by: null,
        comment_id: null,
        comment_until: null,
      },
    ]);
    expect(await listed()).toEqual({ waiting: [], approvals: [[textOf("案 1"), true]] });
  });

  it("管理しない人と、個人のアカウントのコラボレーターは承認できない", async () => {
    for (const as of ["code-a", "code-helper", "code-lead-removed"]) {
      expect((await approve({}, { as })).status, as).toBe(403);
    }
    expect(await stored()).toEqual([]);
  });

  it("画面に出ていた文と今の案が違えば 409 で、今ある承認も残す", async () => {
    await approve();
    await send(f, { action: "edited", body: bodyOf("直した案"), updated: 5 });
    expect((await approve()).status, "承認した文でも、もう今の案でない").toBe(409);
    expect((await approve({ text: textOf("古い画面の案") })).status).toBe(409);
    expect((await approve({ issue: 8 })).status, "案の無い Issue").toBe(409);
    expect(await listed()).toEqual({
      waiting: [textOf("直した案")],
      approvals: [[textOf("案 1"), true]],
    });
  });

  it("GitHub のコメントを書き換えても消しても、承認した文は変わらない", async () => {
    await approve();
    const before = await stored();
    await send(f, { action: "edited", body: bodyOf("広げた案"), updated: 5 });
    await send(f, { action: "deleted", body: bodyOf("広げた案"), updated: 5 });
    expect(await stored()).toEqual(before);
  });

  it("二重に押しても、承認は 1 つ", async () => {
    const both = await Promise.all([approve(), approve()]);
    expect(both.map(({ status }) => status)).toEqual([200, 200]);
    expect(both.filter(({ body }) => body["approved"] === true)).toHaveLength(1);
    expect(both[0]?.body["id"]).toBe(both[1]?.body["id"]);
    expect(await stored()).toHaveLength(1);
  });

  it("新しい案を承認すると、同じ Issue の前の承認だけを取り消し済みにする", async () => {
    await send(f, { id: 3, issue: 8, body: bodyOf("別の Issue", 8) });
    await approve();
    await approve({ issue: 8, text: textOf("別の Issue") }, { now: NOW + 1 });
    await send(f, { id: 4, body: bodyOf("狭めた案") });
    await approve({ text: textOf("狭めた案") }, { as: "code-admin", now: NOW + MIN });
    expect(await listed(NOW + MIN)).toEqual({
      waiting: [],
      approvals: [
        [textOf("狭めた案"), true],
        [textOf("別の Issue"), true],
        [textOf("案 1"), false],
      ],
    });
    expect((await stored())[0]).toMatchObject({ revoked_at: NOW + MIN, revoked_by: "boss" });
  });

  it("期限の切れた承認は有効と返さず、案を待ちに戻し、承認し直せる", async () => {
    await approve();
    const end = NOW + 30 * DAY;
    expect((await listed(end - 1)).approvals).toEqual([[textOf("案 1"), true]]);
    expect(await listed(end)).toEqual({
      waiting: [textOf("案 1")],
      approvals: [[textOf("案 1"), false]],
    });
    expect((await approve({}, { now: end })).body["approved"]).toBe(true);
    expect((await stored())[0], "期限切れは、取り消しにしない").toMatchObject({ revoked_at: null });
  });

  it("閉じた Issue の案は承認できない", async () => {
    await snapshot(T + MIN, [8]);
    expect(await approve()).toMatchObject({
      status: 409,
      body: { error: "閉じた Issue の案は承認できません" },
    });
    expect(await stored()).toEqual([]);
  });

  it("見られないリポジトリは、台帳に無いリポジトリと同じ答えで断る", async () => {
    await send(f, { repository: HIDDEN, id: 2 });
    for (const [as, status] of [
      ["code-admin-external", 400],
      ["code-lead", 403],
    ] as const) {
      const refused = await approve({ repository: HIDDEN }, { as });
      expect(refused.status).toBe(status);
      expect(refused).toEqual(await approve({ repository: "Acme/none" }, { as }));
    }
    expect(await stored()).toEqual([]);
  });

  it("形の合わない中身は断る", async () => {
    for (const body of [null, {}, { id: 1 }]) {
      expect((await ask("DELETE", body)).status).toBe(400);
    }
    for (const over of [{ issue: 0 }, { issue: "7" }, { text: null }, { repository: 1 }]) {
      expect((await approve(over)).status).toBe(400);
    }
  });
});

describe("承認の取り消し", () => {
  let f: Factory;
  beforeEach(async () => {
    f = await Factory.create("live");
    await send(f, {});
  });
  const approved = async (over?: object, asked?: Asked) =>
    String((await approve(over, asked)).body["id"]);
  const revoke = (id: string, asked?: Asked) => ask("DELETE", { id }, asked);

  it("取り消すと有効でなくなり、人と時刻が一覧に出て、同じ文を承認し直せる", async () => {
    const id = await approved();
    const done = { revoked_at: NOW + MIN, revoked_by: "lead" };
    expect(await revoke(id, { now: NOW + MIN })).toEqual({
      status: 200,
      body: { revoked: true, id, ...done },
    });
    const { body } = await ask("GET", undefined, { now: NOW + MIN });
    expect((body as { repositories: object[] }).repositories[0]).toMatchObject({
      proposals: [{ text: textOf("案 1") }],
      approvals: [{ id, active: false, ...done }],
    });

    const again = await approve({}, { now: NOW + 2 * MIN });
    expect(again).toMatchObject({ status: 200, body: { approved: true } });
    expect(again.body["id"]).not.toBe(id);
    expect(await listed(NOW + 2 * MIN)).toEqual({
      waiting: [],
      approvals: [
        [textOf("案 1"), true],
        [textOf("案 1"), false],
      ],
    });
  });

  it("二重に押しても 200 で、初めの時刻と人が残る", async () => {
    const id = await approved();
    await revoke(id, { now: NOW + 1 });
    expect(await revoke(id, { as: "code-admin", now: NOW + MIN })).toEqual({
      status: 200,
      body: { revoked: false, id, revoked_at: NOW + 1, revoked_by: "lead" },
    });
    expect(await stored()).toMatchObject([{ revoked_at: NOW + 1, revoked_by: "lead" }]);
  });

  it("新しい案の承認で取り消されたものは書き換えず、今の承認も止めない", async () => {
    const old = await approved();
    await send(f, { id: 4, body: bodyOf("狭めた案") });
    await approve({ text: textOf("狭めた案") }, { now: NOW + 1 });
    expect((await revoke(old, { as: "code-admin", now: NOW + MIN })).body).toMatchObject({
      revoked: false,
      revoked_at: NOW + 1,
      revoked_by: "lead",
    });
    expect((await listed(NOW + MIN)).approvals?.[0]).toEqual([textOf("狭めた案"), true]);
  });

  it("期限の切れた承認と、閉じた Issue の承認も取り消せる", async () => {
    const id = await approved();
    await snapshot(T + MIN, [8]);
    expect((await revoke(id, { now: NOW + 30 * DAY })).body).toMatchObject({ revoked: true });
  });

  it("管理しない人と、個人のアカウントのコラボレーターは取り消せない", async () => {
    const id = await approved();
    for (const as of ["code-a", "code-helper", "code-lead-removed"]) {
      expect((await revoke(id, { as })).status, as).toBe(403);
    }
    expect(await stored()).toMatchObject([{ revoked_at: null, revoked_by: null }]);
  });

  it("見られないリポジトリの承認は、無い ID と同じ答えで断る", async () => {
    await send(f, { repository: HIDDEN, id: 2 });
    const id = await approved({ repository: HIDDEN }, { as: "code-admin" });
    for (const as of ["code-admin-external", "code-external"]) {
      const refused = await revoke(id, { as });
      expect(refused.status, as).toBe(404);
      expect(refused).toEqual(await revoke("none", { as }));
    }
    expect(await stored()).toMatchObject([{ revoked_at: null }]);
  });
});
