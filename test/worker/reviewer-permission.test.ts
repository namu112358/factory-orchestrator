/**
 * 内の人のレビューを、author_association の見え方で捨てないことを、受け口からオーケストレーターまで流す。
 *
 * 組織のリポジトリでは、籍を非公開にした内の人の author_association が CONTRIBUTOR・NONE で届くことがある。
 * 受け口は、author_association で数えなかった「変更を求める」レビューの書き手について、書き込みの権限を偽の GitHub に聞き
 * （`collaborators/{username}/permission`）、答えをオーケストレーターに人ごとに覚える（PERMISSION_CACHE_MS の間は聞き直さない）。
 * ログイン名はどれも作り物。
 */
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import ignoredEvents from "../../queries/ignored-events.sql?raw";
import { RETRY_MS } from "../../src/director/director.ts";
import { PERMISSION_CACHE_MS } from "../../src/flow/core/rules.ts";
import { PERMISSION_TIMEOUT_MS } from "../../src/ingest/ingest.ts";
import { Factory } from "./support/factory.ts";
import { MIN } from "./support/inputs.ts";
import { fires, implemented, PR, SHA } from "./support/plan-flow.ts";
import { clearRecords, rows } from "./support/records.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

const SHA1 = SHA(1);

/**
 * このリポジトリのブランチから出た PR の、頭の commit へのレビュー。偽の GitHub のレビューに足し（オーケストレーターの見直しが読む今の姿）、
 * 同じレビューの Webhook を返す
 */
const review = (f: Factory, issue: number, login: string, association: string, at: number) => {
  const submittedAt = new Date(at).toISOString();
  f.github.reviews.set(PR(issue), [
    ...(f.github.reviews.get(PR(issue)) ?? []),
    {
      state: "CHANGES_REQUESTED",
      commit_id: SHA1,
      submitted_at: submittedAt,
      author_association: association,
      user: { login },
    },
  ]);
  return {
    event: "pull_request_review",
    payload: {
      action: "submitted",
      review: {
        state: "changes_requested",
        commit_id: SHA1,
        submitted_at: submittedAt,
        author_association: association,
        user: { login },
      },
      pull_request: {
        number: PR(issue),
        head: { ref: `claude/issue-${issue}`, sha: SHA1, repo: { full_name: "owner/repo" } },
        base: { repo: { full_name: "owner/repo" } },
      },
      sender: { login },
    },
  };
};

/** 合図から実装の回 1 を取り、PR を作ってレビュー待ちにする */
const opened = (f: Factory, issue: number) => implemented(f, issue, SHA1);

/** 直しを起動した（直しの待ちから回 2 を起動し、取れる回の仕事が直し） */
async function expectFix(f: Factory, issue: number): Promise<void> {
  await f.settle();
  expect(await f.planOf(issue)).toMatchObject({ turn: "ai", run: 2 });
  expect(fires(f, issue)).toHaveLength(2);
  expect(await f.claim(issue, 2)).toMatchObject({ claimed: true, job: "fix" });
}

/** 直しを起動しない（レビュー待ちのまま） */
async function expectNoFix(f: Factory, issue: number): Promise<void> {
  await f.settle();
  expect(await f.planOf(issue)).toMatchObject({ phase: "review-wait", run: null });
  expect(fires(f, issue)).toHaveLength(1);
}

/** 偽の GitHub に、書き手の権限を聞いた回数 */
const asked = (f: Factory, login: string) =>
  f.github.calls.filter(
    (c) =>
      c.method === "GET" && c.path.toLowerCase().endsWith(`/collaborators/${login}/permission`),
  ).length;

/** 出来事の行の、捨てた理由と、権限を聞いた結果 */
async function recorded(delivery: string) {
  const [row] = await rows<{ ignored: string | null; permission_check: string | null }>(
    "SELECT ignored, permission_check FROM github_events WHERE delivery_id = ?",
    delivery,
  );
  return row;
}

describe("author_association で数えなかったレビューの書き手に、書き込みの権限を聞く（Issue #118）", () => {
  for (const association of ["CONTRIBUTOR", "NONE"]) {
    it(`${association} でも、書き込みの権限のある人の変更を求めるレビューは、受け口が書き手として数える`, async () => {
      const f = await Factory.create("live");
      const issue = association === "NONE" ? 8101 : 8102;
      await opened(f, issue);
      f.github.permissions.set("hidden-member", "write");

      const sent = await f.webhook(review(f, issue, "hidden-member", association, f.now + 2 * MIN));

      expect(sent.status).toBe(200);
      expect(await recorded(sent.delivery)).toEqual({ ignored: null, permission_check: "write" });
      expect(asked(f, "hidden-member")).toBe(1);
    });
  }

  it("admin・maintain の役割も、書き込みの権限として数える（ログイン名の大文字と小文字は区別しない）", async () => {
    const f = await Factory.create("live");
    await opened(f, 8103);
    await opened(f, 8104);
    f.github.permissions.set("org-admin", "admin");
    f.github.permissions.set("maintainer", "maintain");

    const admin = await f.webhook(review(f, 8103, "Org-Admin", "NONE", f.now + 2 * MIN));
    const maintainer = await f.webhook(
      review(f, 8104, "maintainer", "CONTRIBUTOR", f.now + 2 * MIN),
    );

    for (const sent of [admin, maintainer]) {
      expect(await recorded(sent.delivery)).toEqual({ ignored: null, permission_check: "write" });
    }
    expect(asked(f, "org-admin")).toBe(1);
    expect(asked(f, "maintainer")).toBe(1);
  });

  it("書き込みの権限の無い人のレビューは、今までどおり数えず、no-permission が D1 に残る", async () => {
    const f = await Factory.create("live");
    await opened(f, 8105);
    f.github.permissions.set("triager", "triage");

    const stranger = await f.webhook(review(f, 8105, "stranger", "NONE", f.now + 2 * MIN));
    const triager = await f.webhook(review(f, 8105, "triager", "CONTRIBUTOR", f.now + 3 * MIN));

    await expectNoFix(f, 8105);
    expect(await recorded(stranger.delivery)).toEqual({
      ignored: "no-permission",
      permission_check: "denied",
    });
    expect(await recorded(triager.delivery)).toEqual({
      ignored: "no-permission",
      permission_check: "denied",
    });
  });

  it("author_association が内の人なら、GitHub に聞かずに数え、直しを起動する", async () => {
    const f = await Factory.create("live");
    await opened(f, 8106);

    const sent = await f.webhook(review(f, 8106, "owner-person", "OWNER", f.now + 2 * MIN));

    await expectFix(f, 8106);
    expect(await recorded(sent.delivery)).toEqual({ ignored: null, permission_check: null });
    expect(asked(f, "owner-person")).toBe(0);
  });

  it("同じ人について、決めた時間のうちは GitHub に 1 回しか聞かない（過ぎたら聞き直す）", async () => {
    const f = await Factory.create("live");
    await opened(f, 8107);

    for (let i = 0; i < 3; i++) {
      const sent = await f.webhook(review(f, 8107, "stranger", "NONE", f.now + i * MIN));
      expect(await recorded(sent.delivery)).toEqual({
        ignored: "no-permission",
        permission_check: "denied",
      });
    }
    expect(asked(f, "stranger")).toBe(1);

    // 覚えた答えは人ごと（別の人には聞く）
    await f.webhook(review(f, 8107, "someone-else", "NONE", f.now));
    expect(asked(f, "someone-else")).toBe(1);

    // 決めた時間の間は、権限が変わっても覚えた答えを使う。過ぎたら聞き直し、新しい答えで数える
    f.github.permissions.set("stranger", "write");
    await f.advance(PERMISSION_CACHE_MS - 2 * MIN);
    await f.webhook(review(f, 8107, "stranger", "NONE", f.now));
    expect(asked(f, "stranger")).toBe(1);
    await f.advance(2 * MIN);
    const late = await f.webhook(review(f, 8107, "stranger", "NONE", f.now));
    expect(asked(f, "stranger")).toBe(2);
    expect(await recorded(late.delivery)).toEqual({ ignored: null, permission_check: "write" });
  });

  it("聞けなかった（上限・誤り）ときは数えず、no-permission に聞けなかった印を付ける（覚えずに次は聞き直す）", async () => {
    const f = await Factory.create("live");
    await opened(f, 8108);
    f.github.permissions.set("hidden-member", "write");

    f.github.failNext = { count: 1, status: 403 };
    const limited = await f.webhook(review(f, 8108, "hidden-member", "NONE", f.now + 2 * MIN));
    f.github.failNext = { count: 1, status: 502 };
    const broken = await f.webhook(review(f, 8108, "hidden-member", "NONE", f.now + 3 * MIN));

    expect(limited.status).toBe(200);
    for (const sent of [limited, broken]) {
      expect(await recorded(sent.delivery)).toEqual({
        ignored: "no-permission",
        permission_check: "unverified",
      });
    }
    const result = await env.DB.prepare(ignoredEvents).all<Record<string, unknown>>();
    expect(
      result.results.map((r) => ({ reason: r.reason, events: r.events, unverified: r.unverified })),
    ).toEqual([{ reason: "no-permission", events: 2, unverified: 2 }]);

    // 聞けなかったことは覚えないので、次のレビューで聞き直して数える
    const retried = await f.webhook(review(f, 8108, "hidden-member", "NONE", f.now + 4 * MIN));
    expect(asked(f, "hidden-member")).toBe(3);
    expect(await recorded(retried.delivery)).toEqual({ ignored: null, permission_check: "write" });
  });

  it("GitHub が答えを返さないときは、時間切れで聞けなかったとして残し、受け口は 200 を返す", async () => {
    const f = await Factory.create("live");
    await opened(f, 8110);
    f.github.permissions.set("hidden-member", "write");
    f.permissionTimeoutMs = 50;
    f.github.hangNext = 1;

    const sent = await f.webhook(review(f, 8110, "hidden-member", "NONE", f.now + 2 * MIN));

    expect(sent.status).toBe(200);
    expect(await recorded(sent.delivery)).toEqual({
      ignored: "no-permission",
      permission_check: "unverified",
    });
    expect(asked(f, "hidden-member")).toBe(1);
    await expectNoFix(f, 8110);
  });

  it("D1 に書けないときは、権限を聞いた結果も送り待ちに積み、D1 が戻ると行に入る", async () => {
    const f = await Factory.create("live");
    await opened(f, 8111);
    f.github.permissions.set("hidden-member", "write");

    f.workerDbDown = true;
    f.directorDbDown = true;
    const sent = await f.webhook(review(f, 8111, "hidden-member", "NONE", f.now + 2 * MIN));

    expect(sent.status).toBe(200);
    expect(sent.body).toEqual({ stored: true, deferred: true });
    expect(await recorded(sent.delivery), "まだ書けていない").toBeUndefined();

    f.workerDbDown = false;
    f.directorDbDown = false;
    await f.advance(RETRY_MS);
    expect(await recorded(sent.delivery)).toEqual({ ignored: null, permission_check: "write" });
  });

  it("受け口の既定の待ち時間は、GitHub の Webhook が切れる 10 秒より短い", () => {
    expect(PERMISSION_TIMEOUT_MS).toBe(5_000);
  });

  it("読み取りのトークンが無いときは、GitHub に聞かずに聞けなかったとして残す", async () => {
    const f = await Factory.create("live");
    await opened(f, 8109);
    f.extraVars = { GITHUB_READ_TOKEN: "" };

    const sent = await f.webhook(review(f, 8109, "hidden-member", "NONE", f.now + 2 * MIN));

    expect(await recorded(sent.delivery)).toEqual({
      ignored: "no-permission",
      permission_check: "unverified",
    });
    expect(asked(f, "hidden-member")).toBe(0);
  });
});
