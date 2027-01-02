/**
 * 会話で進めた PR（Issue のブランチでない、App が作った PR）が土台と衝突したら、直しの回が解く。受け口からオーケストレーター・
 * 偽の GitHub・`/claim`・`/done` まで通して確かめる。検査とレビューが通った draft は Ready にする。値はすべて作り物。
 */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ATTENDED_QUIET_MS } from "../../src/director/core/attended.ts";
import type { Director } from "../../src/director/director.ts";
import { BASE_MOVED_DELAY_MS } from "../../src/director/plan.ts";
import type { ReadyRequest } from "../../src/dispatch/core/dispatch.ts";
import {
  CONFLICT_FIX_GAP_MS,
  GATE_CHECKS,
  ROUTINE_PR_AUTHOR,
  START_DEADLINE_MS,
} from "../../src/flow/core/rules.ts";
import type { PrFact } from "../../src/github/core/pulls.ts";
import { forgetReadTokens } from "../../src/github/read-token.ts";
import { testAppPem } from "./support/app-key.ts";
import { awaitMarkOf, deliver, opened, ownerApproves, REF } from "./support/attended.ts";
import { Factory } from "./support/factory.ts";
import { FAKE_REPOSITORY, type FakePull } from "./support/fake-github.ts";
import { approvable, checks, fires, poke, SHA, start } from "./support/plan-flow.ts";
import { clearRecords, count, leave, rows } from "./support/records.ts";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

type Gates = typeof GATE_CHECKS;

function conflicts(pull: FakePull, yes: boolean): void {
  pull.mergeable = !yes;
  pull.mergeableState = yes ? "dirty" : "clean";
}

/** 土台が進み、衝突を計算し終えるまで待つ */
async function baseMoves(f: Factory): Promise<void> {
  const payload = {
    ref: "refs/heads/main",
    after: SHA(4242),
    repository: { full_name: FAKE_REPOSITORY },
    sender: { login: "someone" },
  };
  await f.webhook({ event: "push", payload });
  await f.advance(BASE_MOVED_DELAY_MS);
  await f.settle();
}

const talked = (session: string, pr: number, at: number) =>
  env.DB.prepare(
    "INSERT INTO session_pulls (repository, session_id, pr, title, at) VALUES (?, ?, ?, 'x', ?)",
  )
    .bind(FAKE_REPOSITORY, session, pr, at)
    .run();

describe("会話で進めた PR が土台と衝突した", () => {
  it("衝突 → 直しの回が、その PR のブランチを受け取る → 解けたら会話に戻す", async () => {
    const f = await Factory.create("live");
    const pull = await opened(f, 7101);
    await f.advance(ATTENDED_QUIET_MS);
    conflicts(pull, true);
    await baseMoves(f);
    expect(fires(f, 7101)).toHaveLength(1);

    const claim = await f.claim(7101, 1, "session-fix");
    expect(claim).toMatchObject({ claimed: true, job: "fix", branch: REF, pull: 7101 });
    await f.settle();
    expect(f.github.labelsOf(7101)).toContain("state:working");

    pull.sha = SHA(71_010);
    conflicts(pull, false);
    await deliver(f, pull);
    expect(await f.done(7101, 1, "fixed", claim.token as string)).toBe(200);
    await f.settle();
    expect(await f.planOf(7101)).toMatchObject({ phase: "human-driven", turn: "human" });
    expect(f.github.labelsOf(7101)).toEqual([]);
    expect(fires(f, 7101)).toHaveLength(1);
  });

  it("解いてから 1 時間たたずにまた衝突したら、会話に任せたまま待ち、1 時間たったら 1 回だけ頼む", async () => {
    const f = await Factory.create("live");
    const pull = await opened(f, 7112);
    await f.advance(ATTENDED_QUIET_MS);
    conflicts(pull, true);
    await baseMoves(f);
    const askedAt = Date.now();
    const { token } = await f.claim(7112, 1, "session-fix");
    pull.sha = SHA(71_120);
    conflicts(pull, false);
    await deliver(f, pull);
    expect(await f.done(7112, 1, "fixed", token as string)).toBe(200);
    await f.settle();
    conflicts(pull, true);
    await f.advance(ATTENDED_QUIET_MS);
    await baseMoves(f);
    expect(await f.planOf(7112)).toMatchObject({ phase: "human-driven", wait: null });
    expect(f.github.labelsOf(7112)).toEqual([]);
    expect(fires(f, 7112)).toHaveLength(1);
    await f.advance(askedAt + CONFLICT_FIX_GAP_MS - Date.now());
    await f.settle();
    expect(fires(f, 7112)).toHaveLength(2);
  });

  it("会話が動いている間は待ち、手を離してから頼む", async () => {
    const f = await Factory.create("live");
    const pull = await opened(f, 7102);
    await talked("session-talk", 7102, f.now);
    await f.advance(ATTENDED_QUIET_MS);
    expect(await f.toolResult("session-talk")).toBe(200);
    conflicts(pull, true);
    await baseMoves(f);
    expect(fires(f, 7102), "会話が動いたばかり").toHaveLength(0);
    await f.advance(ATTENDED_QUIET_MS);
    await f.settle();
    expect(fires(f, 7102)).toHaveLength(1);
  });

  it("push の変更ファイルを読む見直しと土台の進みが重なっても、衝突を見落とさない", async () => {
    const f = await Factory.create("live");
    const pull = await opened(f, 7114);
    await f.settle();
    await f.advance(ATTENDED_QUIET_MS);
    pull.sha = SHA(71_140);
    conflicts(pull, true);
    await deliver(f, pull);
    await baseMoves(f);
    await f.advance(ATTENDED_QUIET_MS);
    await f.settle();
    expect(fires(f, 7114)).toHaveLength(1);
  });

  it("待つ間に会話が解いたら、頼まない", async () => {
    const f = await Factory.create("live");
    const pull = await opened(f, 7103);
    conflicts(pull, true);
    await baseMoves(f);
    conflicts(pull, false);
    await f.advance(ATTENDED_QUIET_MS);
    await f.settle();
    expect(fires(f, 7103)).toHaveLength(0);
  });

  it("問いで止まった後に衝突が消えたら、人待ちを解いてラベルを外す", async () => {
    const f = await Factory.create("live");
    const pull = await opened(f, 7104);
    await f.advance(ATTENDED_QUIET_MS);
    conflicts(pull, true);
    await baseMoves(f);
    const { token } = await f.claim(7104, 1, "session-fix");
    expect(await f.done(7104, 1, "blocked", token as string)).toBe(200);
    await f.settle();
    expect(await f.planOf(7104)).toMatchObject({ phase: "human-wait", wait: "answer" });
    expect(f.github.labelsOf(7104)).toEqual(["state:needs-answer"]);

    conflicts(pull, false);
    await deliver(f, pull);
    await f.settle();
    expect(await f.planOf(7104)).toMatchObject({ phase: "human-driven", wait: null });
    expect(f.github.labelsOf(7104)).toEqual([]);
  });

  it("push の Webhook を取りこぼした頭も、見てから 30 分は待つ", async () => {
    const f = await Factory.create("live");
    const pull = await opened(f, 7111);
    await f.advance(ATTENDED_QUIET_MS);
    pull.sha = SHA(71_110);
    conflicts(pull, true);
    await baseMoves(f);
    expect(fires(f, 7111)).toHaveLength(0);
    await f.advance(ATTENDED_QUIET_MS);
    await f.settle();
    expect(fires(f, 7111)).toHaveLength(1);
  });

  it("毎時の突き合わせでも見つける", async () => {
    const f = await Factory.create("live");
    const pull = await opened(f, 7105);
    conflicts(pull, true);
    await f.advance(ATTENDED_QUIET_MS);
    await f.cron();
    await f.settle();
    expect(fires(f, 7105)).toHaveLength(1);
  });

  it("人の名前の PR・fork の PR・衝突していない PR・閉じた PR には頼まず、台帳にも載せない", async () => {
    const f = await Factory.create("live");
    conflicts(await opened(f, 7106, { author: "someone" }), true);
    conflicts(await opened(f, 7107, { fork: true }), true);
    checks(f, (await opened(f, 7108)).sha, "success");
    const closed = await opened(f, 7109);
    conflicts(closed, true);
    closed.state = "closed";
    await deliver(f, closed, "closed");
    await f.advance(ATTENDED_QUIET_MS);
    await baseMoves(f);
    for (const pr of [7106, 7107, 7108, 7109]) {
      expect(fires(f, pr), `#${pr}`).toHaveLength(0);
      expect(await f.planOf(pr), `#${pr}`).toBeUndefined();
    }
    expect(
      await count("SELECT COUNT(*) AS n FROM plan_shadow WHERE issue = 7106"),
      "人の PR は読まない",
    ).toBe(0);
  });
});

const APP = 12345;

function answer(f: Factory, { sha }: Pick<FakePull, "sha">, conclusion: string, app = APP): void {
  const named = { name: "merge-approval", status: "completed", conclusion, app: { id: app } };
  f.github.checks.get(sha)!.push(named);
}

/** 受け口が読み取った、チェックかレビューの事実 */
const tell = (f: Factory, { number: pr, sha }: FakePull, more: object) => {
  const fact = { id: 1, pr, issue: null, sha, startedAt: null, completedAt: f.now, ...more };
  const pull = fact as unknown as PrFact;
  return f.stub.receive({ deliveryId: crypto.randomUUID(), issue: 0, event: null, pull });
};

const waived = async (f: Factory, pull: FakePull) => {
  checks(f, pull.sha, "success");
  answer(f, pull, "success");
  await runInDurableObject(f.stub, (d: Director) => d.draftCheck({ approved: pull.number }));
};
const broken = async (f: Factory, pull: FakePull) => {
  checks(f, pull.sha, "failure", "success");
  answer(f, pull, "neutral");
  const check = { name: "check", appSlug: "github-actions", conclusion: "failure" };
  await tell(f, pull, { kind: "check", ...check });
};
const asked = async (f: Factory, pull: FakePull) => {
  const by = { user: { login: "dev-c", type: "User" }, author_association: "OWNER" };
  const at = { commit_id: pull.sha, submitted_at: new Date(f.now).toISOString() };
  f.github.reviews.set(pull.number, [{ state: "CHANGES_REQUESTED", ...by, ...at }]);
  const read = { reviewer: "dev-c", reviewerKind: "human", blocking: null, nonblocking: null };
  const state = "changes_requested";
  await tell(f, pull, { kind: "review", ...read, state, parsed: null, submittedAt: f.now });
};

describe("担当者が離れている間（AFK）に、衝突していない会話の PR が Approve を待っている", () => {
  /** 検査とレビューが通った PR を開き、見直した。担当者は someone */
  async function waiting(number: number, over: Partial<FakePull> = {}, away = true) {
    await env.DB.exec("DELETE FROM afk");
    forgetReadTokens();
    const f = await Factory.create("live");
    f.extraVars = { GITHUB_APP_ID: String(APP), GITHUB_APP_PRIVATE_KEY: await testAppPem() };
    const since = f.now;
    if (away) await leave("someone", since);
    checks(f, SHA(number), "success", "success");
    answer(f, { sha: SHA(number) }, "neutral");
    const pull = await opened(f, number, over);
    await f.settle();
    return { f, pull, since };
  }

  const reviewsRead = (f: Factory, pr: number) =>
    f.github.calls.filter((c) => c.path.includes(`/pulls/${pr}/reviews`)).length;

  it.each([
    ["Ready の PR", false],
    ["draft の PR", true],
  ])("%sに印を付け、直しは起動しない", async (_, draft) => {
    const { f, since } = await waiting(7511, { draft });
    expect(await awaitMarkOf(f, 7511)).toBe(since);
    expect(fires(f, 7511)).toHaveLength(0);
  });

  it("人が draft に戻した PR も、待っていれば印を付ける", async () => {
    const { f, pull } = await waiting(7512, {}, false);
    pull.draft = true;
    await leave("someone", f.now);
    await deliver(f, pull, "converted_to_draft");
    await f.settle();
    expect(await awaitMarkOf(f, 7512)).not.toBeNull();
    expect(pull.draft).toBe(true);
  });

  it("担当者が離れていなければ、印を付けず、Ready の PR のレビューも読まない", async () => {
    const { f } = await waiting(7513, {}, false);
    expect([await awaitMarkOf(f, 7513), reviewsRead(f, 7513)]).toEqual([null, 0]);
  });

  it.each([
    ["Ready の PR", false],
    ["draft の PR", true],
  ])("%sは、待たなくなると、突き合わせを待たずに印を外す", async (_, draft) => {
    for (const change of [ownerApproves, waived, broken, asked]) {
      const { f, pull } = await waiting(7514, { draft });
      expect(await awaitMarkOf(f, 7514), change.name).not.toBeNull();
      await change(f, pull);
      await f.advance(2 * 60_000);
      await f.settle();
      expect(await awaitMarkOf(f, 7514), change.name).toBeNull();
    }
  });

  it("検査を読めなければ、印を替えない", async () => {
    const { f, pull, since } = await waiting(7515);
    f.github.statusesAnswer = { status: 500, message: "Server Error" };
    await broken(f, pull);
    await f.settle();
    expect(await awaitMarkOf(f, 7515)).toBe(since);
  });
});

describe("担当者が離れている間（AFK）に、会話で進めた PR が土台と衝突した", () => {
  const HOUR = 60 * 60_000;
  type Held = { away?: string; approval?: string; app?: number; ci?: "success" | "failure" };

  /** 検査とレビューの結果が付いた draft の PR を、衝突したまま開いた。担当者は someone */
  async function held(number: number, o: Held = {}, hours: number | null = null) {
    const { away = "someone", approval = "neutral", app = APP, ci = "success" } = o;
    await env.DB.exec("DELETE FROM afk");
    forgetReadTokens();
    const f = await Factory.create("live");
    f.extraVars = { GITHUB_APP_ID: String(APP), GITHUB_APP_PRIVATE_KEY: await testAppPem() };
    const until = hours === null ? null : f.now + hours * HOUR;
    await env.DB.prepare("INSERT INTO afk (login, since, until) VALUES (?, ?, ?)")
      .bind(away, f.now, until)
      .run();
    checks(f, SHA(number), ci, "success");
    answer(f, { sha: SHA(number) }, approval, app);
    const conflict = { mergeable: false, mergeableState: "dirty" };
    const pull = await opened(f, number, { draft: true, ...conflict });
    await f.settle();
    await f.advance(ATTENDED_QUIET_MS);
    return { f, pull, until };
  }

  it("衝突だけなら、計算中を挟んでも直さず、会話に任せたまま置き、終わりの予定を過ぎると直す", async () => {
    const { f, pull, until } = await held(7501, {}, 10);
    await baseMoves(f);
    Object.assign(pull, { mergeable: null, mergeableState: "unknown" });
    await baseMoves(f);
    conflicts(pull, true);
    await f.advance(until! - 60_000 - f.now);
    await f.settle();
    expect(await f.planOf(7501)).toMatchObject({ phase: "human-driven", wait: null });
    expect(f.github.labelsOf(7501)).toEqual([]);
    expect([fires(f, 7501).length, pull.draft]).toEqual([0, true]);

    await f.advance(60_000);
    await f.settle();
    expect(fires(f, 7501), "突き合わせを待たない").toHaveLength(1);
  });

  it.each<[string, Held]>([
    ["担当者が離れていない", { away: "dev-z" }],
    ["Approve が要らない", { approval: "success" }],
    ["ほかの App の答え", { app: APP + 1 }],
    ["検査も落ちている", { ci: "failure" }],
  ])("%sなら、今までどおり直す", async (_, o) => {
    const { f } = await held(7502, o);
    await baseMoves(f);
    expect(fires(f, 7502)).toHaveLength(1);
  });

  it("検査を読めなければ、今までどおり直す。Approve を待っていた印は替えない", async () => {
    const { f } = await held(7503);
    const mark = await awaitMarkOf(f, 7503);
    expect(mark).not.toBeNull();
    f.github.statusesAnswer = { status: 500, message: "Server Error" };
    await baseMoves(f);
    expect(fires(f, 7503)).toHaveLength(1);
    expect(await awaitMarkOf(f, 7503)).toBe(mark);
  });

  it("置いている間に Approve されるか、要らなくなるか、ほかも落ちるか、担当者が替わると、突き合わせを待たずに直す", async () => {
    const handed = async (f: Factory, pull: FakePull) => {
      pull.assignees = ["dev-b"];
      await deliver(f, pull, "assigned");
    };
    for (const change of [ownerApproves, waived, handed, broken, asked]) {
      const { f, pull } = await held(7504);
      await baseMoves(f);
      expect(fires(f, 7504), change.name).toHaveLength(0);
      await change(f, pull);
      await f.advance(2 * 60_000);
      await f.settle();
      expect(fires(f, 7504), change.name).toHaveLength(1);
    }
  });
});

describe("会話で進めた PR の直しが始まった後", () => {
  it("起動した後に向き先が替わったら、その PR の今の向き先を土台として渡す", async () => {
    const f = await Factory.create("live");
    const pull = await opened(f, 7115);
    await f.advance(ATTENDED_QUIET_MS);
    conflicts(pull, true);
    await baseMoves(f);
    pull.base = "someone/lower";
    await deliver(f, pull, "edited");
    expect(await f.claim(7115, 1, "session-fix")).toMatchObject({
      claimed: true,
      job: "fix",
      branch: REF,
      base: "someone/lower",
    });
  });

  it("PR に書いた問いに、人が PR へのコメントで答えたら、直しを続ける", async () => {
    const f = await Factory.create("live");
    const pull = await opened(f, 7110);
    await f.advance(ATTENDED_QUIET_MS);
    conflicts(pull, true);
    await baseMoves(f);
    const { token } = await f.claim(7110, 1, "session-fix");
    expect(await f.done(7110, 1, "blocked", token as string, { comment_id: 800 })).toBe(200);
    await f.settle();
    await f.advance(1000);
    const at = new Date(f.now).toISOString();
    const comment = (number: number, labels: string[], body = "両方残してください") => ({
      event: "issue_comment",
      payload: {
        action: "created",
        issue: {
          number,
          updated_at: at,
          user: { login: ROUTINE_PR_AUTHOR },
          labels: labels.map((name) => ({ name })),
          pull_request: { url: "x" },
        },
        comment: {
          id: 801,
          created_at: at,
          user: { login: "someone", type: "User" },
          author_association: "OWNER",
          body,
        },
        sender: { login: "someone" },
      },
    });
    for (const mark of ["push-check-findings", "local-ci-record"])
      await f.webhook(comment(7110, f.github.labelsOf(7110), `<!-- ${mark} clone=0 -->\n### 記録`));
    await f.settle();
    expect(fires(f, 7110), "フックの記録は答えでない").toHaveLength(1);
    await f.webhook(comment(7110, f.github.labelsOf(7110)));
    await f.settle();
    expect(fires(f, 7110)).toHaveLength(2);

    await f.webhook(comment(7199, ["state:needs-answer"]));
    await f.settle();
    expect(await f.planOf(7199), "受け持っていない PR").toBeUndefined();
  });

  it("直しの途中で別の PR の上に積み直されたら、枠とラベルを手放し、閉じたら終わる", async () => {
    const f = await Factory.create("live");
    const running = await opened(f, 7112);
    const asking = await opened(f, 7113);
    await f.advance(ATTENDED_QUIET_MS);
    conflicts(running, true);
    conflicts(asking, true);
    await baseMoves(f);
    await f.claim(7112, 1, "session-running");
    const { token } = await f.claim(7113, 1, "session-asking");
    expect(await f.done(7113, 1, "blocked", token as string)).toBe(200);
    await f.settle();

    running.base = "someone/lower";
    asking.base = "someone/lower";
    await f.advance(60 * 60_000);
    await f.cron();
    await f.settle();
    for (const pull of [running, asking]) {
      expect(await f.planOf(pull.number)).toMatchObject({
        phase: "human-driven",
        turn: "human",
        wait: null,
      });
      expect(f.github.labelsOf(pull.number)).toEqual([]);
      pull.state = "closed";
      await deliver(f, pull, "closed");
      await f.settle();
      expect(await f.planOf(pull.number)).toMatchObject({ phase: "done" });
    }
  });
});

describe("App のトークンで、会話で進めた PR に状態のラベルを写す", () => {
  /** オーケストレーターが GitHub App のトークンで書く台 */
  async function withApp(): Promise<Factory> {
    forgetReadTokens();
    const f = await Factory.create("live");
    f.extraVars = { GITHUB_APP_ID: "12345", GITHUB_APP_PRIVATE_KEY: await testAppPem() };
    return f;
  }

  async function conflicted(f: Factory, number: number): Promise<FakePull> {
    const pull = await opened(f, number);
    await f.advance(ATTENDED_QUIET_MS);
    conflicts(pull, true);
    await baseMoves(f);
    expect(fires(f, number)).toHaveLength(1);
    return pull;
  }

  const results = (issue: number) =>
    rows("SELECT DISTINCT result FROM github_writes WHERE kind = 'label' AND issue = ?", issue);

  it("直しの回の間は state:working が付き、終わると外れる", async () => {
    const f = await withApp();
    const pull = await conflicted(f, 7301);
    const { token } = await f.claim(7301, 1, "session-fix");
    await f.settle();
    expect(f.github.labelsOf(7301)).toEqual(["state:working"]);

    pull.sha = SHA(73_010);
    conflicts(pull, false);
    await deliver(f, pull);
    expect(await f.done(7301, 1, "fixed", token as string)).toBe(200);
    await f.settle();
    expect(f.github.labelsOf(7301)).toEqual([]);
    expect(await results(7301)).toEqual([{ result: "written" }]);
  });

  it("問いで止まると state:needs-answer が付く", async () => {
    const f = await withApp();
    await conflicted(f, 7302);
    const { token } = await f.claim(7302, 1, "session-fix");
    expect(await f.done(7302, 1, "blocked", token as string)).toBe(200);
    await f.settle();
    expect(f.github.labelsOf(7302)).toEqual(["state:needs-answer"]);
  });

  it("期限切れの人待ちは、人が state:needs-help を外すと解ける", async () => {
    const f = await withApp();
    const pull = await conflicted(f, 7303);
    for (let i = 0; i < 2; i++) {
      await f.advance(START_DEADLINE_MS);
      await f.settle();
    }
    expect(await f.planOf(7303)).toMatchObject({ phase: "human-wait", wait: "expired" });
    expect(f.github.labelsOf(7303)).toEqual(["state:needs-help"]);

    f.github.removeLabel(7303, "state:needs-help");
    await deliver(f, pull, "unlabeled");
    await f.settle();
    expect(await f.planOf(7303)).toMatchObject({ wait: null });
    expect(f.github.labelsOf(7303)).not.toContain("state:needs-help");
  });

  it("Issue への書き込みは、今までどおり通る", async () => {
    const f = await withApp();
    await start(f, 7304);
    expect(f.github.labelsOf(7304)).toContain("state:working");
    expect(await results(7304)).toEqual([{ result: "written" }]);
  });
});

describe("会話で進めた draft の PR の検査が通った", () => {
  /** 頭の commit の検査とレビューが通り、最後のチェックの完了が届いた */
  async function passes(f: Factory, pull: FakePull, id: number): Promise<void> {
    checks(f, pull.sha, "success");
    const at = new Date(f.now).toISOString();
    const side = { repo: { full_name: FAKE_REPOSITORY } };
    await f.webhook({
      event: "check_run",
      payload: {
        action: "completed",
        check_run: {
          id,
          name: "pullfrog-approval",
          status: "completed",
          conclusion: "success",
          head_sha: pull.sha,
          started_at: at,
          completed_at: at,
          app: { slug: "pullfrog" },
          pull_requests: [
            {
              number: pull.number,
              head: { ...side, ref: pull.ref, sha: pull.sha },
              base: { ...side, ref: "main" },
            },
          ],
        },
        repository: { full_name: FAKE_REPOSITORY },
        sender: { login: "pullfrog[bot]" },
      },
    });
    await f.settle();
  }

  it("すぐ Ready にする。検査の途中では、しない", async () => {
    const f = await Factory.create("live");
    const pull = await opened(f, 7201, { draft: true });
    checks(f, pull.sha, "success", "pending");
    await f.settle();
    expect(pull.draft, "レビューの途中").toBe(true);
    await passes(f, pull, 72_010);
    expect(pull.draft).toBe(false);
  });

  it("合図が落ちても、毎時の突き合わせで Ready にする", async () => {
    const f = await Factory.create("live");
    const pull = await opened(f, 7202, { draft: true });
    await f.settle();
    checks(f, pull.sha, "success");
    await f.advance(60 * 60_000);
    await f.cron();
    await f.settle();
    expect(pull.draft).toBe(false);
  });

  it("next:human の間は draft のままで、外したら Ready にする", async () => {
    const f = await Factory.create("live");
    const pull = await opened(f, 7203, { draft: true });
    f.github.labels.set(7203, new Set(["next:human"]));
    await passes(f, pull, 72_030);
    expect(pull.draft).toBe(true);
    f.github.labels.set(7203, new Set());
    await deliver(f, pull, "unlabeled");
    await f.settle();
    expect(pull.draft).toBe(false);
  });

  it("人の名前の PR と、別の PR の上に積んだ PR は draft のまま", async () => {
    const f = await Factory.create("live");
    const theirs = await opened(f, 7204, { draft: true, author: "someone" });
    const stacked = await opened(f, 7205, { draft: true, base: "someone/lower" });
    await passes(f, theirs, 72_040);
    await passes(f, stacked, 72_050);
    expect([theirs.draft, stacked.draft]).toEqual([true, true]);
  });

  it("draft に戻した出来事が、後の出来事より遅れて届いても、落ちても、同じ頭では Ready にしない", async () => {
    const f = await Factory.create("live");
    const late = await opened(f, 7207, { draft: true });
    const lost = await opened(f, 7208, { draft: true });
    for (const pull of [late, lost]) {
      await passes(f, pull, pull.number * 10);
      expect(pull.draft).toBe(false);
      pull.draft = true;
    }
    const turnedAt = f.now;
    await f.advance(60_000);
    await deliver(f, late, "unlabeled");
    await deliver(f, late, "converted_to_draft", turnedAt);
    await deliver(f, lost, "unlabeled");
    await f.advance(60 * 60_000);
    await f.cron();
    await f.settle();
    expect([late.draft, lost.draft]).toEqual([true, true]);
  });

  it("Ready にし終えた頭を、Webhook が届く前から覚える。ほかの頭とは分ける", async () => {
    const f = await Factory.create("live");
    const pull = await opened(f, 7211, { draft: true });
    const head = { kind: "ready", issue: 7211, pr: 7211, sha: pull.sha } as const;
    const next = { ...head, sha: SHA(72_111) };
    const wasReady = (request: ReadyRequest) =>
      runInDurableObject(f.stub, (d: Director) => d.wasReady(request));
    const noteReady = (request: ReadyRequest) =>
      runInDurableObject(f.stub, (d: Director) => d.noteReady(request));
    expect(await wasReady(head)).toBe(false);
    await passes(f, pull, 72_110);
    expect(await wasReady(head)).toBe(true);
    expect(await wasReady(next)).toBe(false);
    await noteReady(next);
    await noteReady(next);
    expect(await wasReady(next), "2 度知らせても同じ").toBe(true);
  });

  it("Ready で開いた PR を人が draft に戻したら、同じ頭では Ready にしない", async () => {
    const f = await Factory.create("live");
    const pull = await opened(f, 7209);
    pull.draft = true;
    await deliver(f, pull, "converted_to_draft");
    await passes(f, pull, 72_090);
    expect(pull.draft).toBe(true);
  });

  it("Ready にした後の担当者の書き込みを受け直す間に draft に戻しても、また Ready にしない", async () => {
    const f = await Factory.create("live");
    const pull = await opened(f, 7210, { draft: true });
    await passes(f, pull, 72_100);
    pull.draft = true;
    f.readyQueue.push({
      id: "msg-retry",
      notBefore: f.now,
      attempts: 2,
      body: { kind: "ready", issue: 7210, pr: 7210, sha: pull.sha },
    });
    await f.settle();
    expect(pull.draft).toBe(true);
  });

  it("人が draft に戻したら、同じ頭では Ready にせず、新しい頭で通ればする", async () => {
    const f = await Factory.create("live");
    const pull = await opened(f, 7206, { draft: true });
    await passes(f, pull, 72_060);
    expect(pull.draft).toBe(false);
    await f.advance(60_000);
    await deliver(f, pull, "ready_for_review");
    await f.settle();
    await f.advance(60_000);
    pull.draft = true;
    await deliver(f, pull, "converted_to_draft");
    await f.settle();
    await f.advance(60 * 60_000);
    await f.cron();
    await f.settle();
    expect(pull.draft, "同じ頭").toBe(true);
    pull.sha = SHA(72_061);
    await deliver(f, pull);
    await passes(f, pull, 72_061);
    expect(pull.draft, "新しい頭").toBe(false);
  });
});

describe("会話で進めた draft の PR に、覚えた門のチェックが付かない", () => {
  const HOUR = 60 * 60_000;
  const TELL = 3.75 * HOUR;

  /** Issue のブランチの PR で、門が付いたのを覚えさせる */
  const LEARNED = 7301;

  /** 頭の commit の検査とレビューが今通った。gates の門も付いた */
  function green(f: Factory, { sha }: Pick<FakePull, "sha">, gates: Gates = []): void {
    checks(f, sha, "success");
    const at = new Date(f.now).toISOString();
    const attached = gates.map((g) => ({
      name: g.name,
      status: "completed",
      conclusion: "success",
      app: { slug: g.appSlug },
    }));
    const passed = f.github.checks.get(sha) ?? [];
    f.github.checks.set(
      sha,
      [...passed, ...attached].map((c) => ({ ...c, completed_at: at })),
    );
  }

  async function learned(f: Factory): Promise<void> {
    await approvable(f, LEARNED);
    green(f, { sha: SHA(LEARNED) }, GATE_CHECKS);
    await poke(f, LEARNED);
    await f.settle();
  }

  const review = async (f: Factory, pull: FakePull) => {
    await deliver(f, pull);
    await f.settle();
  };
  const told = (pull: FakePull) =>
    count(
      `SELECT COUNT(*) AS n FROM plan_shadow WHERE issue = ${pull.number} AND actions LIKE '%"type":"wait"%'`,
    );
  /** 頭を替える書き込み */
  const moves = (f: Factory, pull: FakePull) =>
    f.github.writes.filter(
      (w) => w.path.includes(`/pulls/${pull.number}/`) || w.path.includes("/git/"),
    );

  it("期限の時刻に、合図が無くても 1 回だけ人待ちにする。頭は替えず、付けば解けて Ready になる", async () => {
    const f = await Factory.create("live");
    await learned(f);
    const pull = await opened(f, 7302, { draft: true });
    green(f, pull);
    await review(f, pull);
    expect(await f.planOf(7302)).toMatchObject({ phase: "human-driven", wait: null });
    await f.advance(TELL - 60_000);
    await f.settle();
    expect([await told(pull), pull.draft]).toEqual([0, true]);
    await f.advance(60_000);
    await f.settle();
    expect(await f.planOf(7302)).toMatchObject({ phase: "human-wait", wait: "gate-missing" });
    expect(f.github.labelsOf(7302)).toEqual(["state:needs-help"]);

    pull.sha = SHA(73_020);
    green(f, pull);
    await review(f, pull);
    await f.advance(TELL + HOUR);
    await f.cron();
    await f.settle();
    expect(await f.planOf(7302)).toMatchObject({ phase: "human-wait", wait: "gate-missing" });
    expect(await told(pull)).toBe(1);
    expect(moves(f, pull)).toEqual([]);

    green(f, pull, GATE_CHECKS);
    await review(f, pull);
    expect(await f.planOf(7302)).toMatchObject({ phase: "human-driven", wait: null });
    expect([pull.draft, f.github.labelsOf(7302)]).toEqual([false, []]);
  });

  it("next:human の間は知らせず、台帳にも載せない", async () => {
    const f = await Factory.create("live");
    await learned(f);
    const pull = await opened(f, 7304, { draft: true });
    f.github.labels.set(7304, new Set(["next:human"]));
    green(f, pull);
    await review(f, pull);
    await f.advance(TELL + HOUR);
    await f.cron();
    await f.settle();
    expect(await f.planOf(7304)).toBeUndefined();
    expect(pull.draft).toBe(true);
  });

  it("人待ちの間に土台と衝突したら、直しの回に進む", async () => {
    const f = await Factory.create("live");
    await learned(f);
    const pull = await opened(f, 7306, { draft: true });
    green(f, pull);
    await review(f, pull);
    await f.advance(TELL);
    await f.settle();
    expect(await f.planOf(7306)).toMatchObject({ wait: "gate-missing" });
    conflicts(pull, true);
    await baseMoves(f);
    expect(fires(f, 7306)).toHaveLength(1);
    expect(f.github.labelsOf(7306)).not.toContain("state:needs-help");
  });

  it("覚えていない門は待たず、すぐ Ready にする", async () => {
    const f = await Factory.create("live");
    const pull = await opened(f, 7307, { draft: true });
    green(f, pull);
    await review(f, pull);
    expect(pull.draft).toBe(false);
  });
});

describe("会話で進めた PR に、Ready の後に通っていないチェックが残った", () => {
  const HOUR = 60 * 60_000;

  /** 設定の名前とレビュー役は通り、一覧に無いチェックは conclusion（null なら流れている途中） */
  function extra(f: Factory, { sha }: FakePull, conclusion: string | null, queued = false): void {
    checks(f, sha, "success");
    const at = new Date(f.now).toISOString();
    const run = (name: string, slug: string, result: string | null) => ({
      name,
      status: result === null ? "in_progress" : "completed",
      conclusion: result,
      app: { slug },
      started_at: at,
      ...(result === null ? {} : { completed_at: at }),
    });
    const queue = queued ? [run("Mergify Merge Queue", "mergify", null)] : [];
    const passed = f.github.checks.get(sha) ?? [];
    f.github.checks.set(sha, [...passed, run("extra", "someone", conclusion), ...queue]);
  }

  /** 一覧に無いチェックが終わった合図 */
  async function ended(f: Factory, pull: FakePull): Promise<void> {
    await runInDurableObject(f.stub, (d: Director) => d.draftCheck(pull.number));
    await f.advance(60_000);
    await f.settle();
  }

  const told = (pull: FakePull) =>
    count(
      `SELECT COUNT(*) AS n FROM plan_shadow WHERE issue = ${pull.number} AND actions LIKE '%"type":"wait"%'`,
    );

  const later = async (f: Factory, ms: number) => {
    await f.advance(ms);
    await f.cron();
    await f.settle();
  };

  it.each(["failure", null])(
    "%s のまま 4 時間で 1 回だけ知らせ、直しは頼まず、通れば解く",
    async (c) => {
      const f = await Factory.create("live");
      const pull = await opened(f, 7401);
      await f.settle();
      extra(f, pull, c);
      await ended(f, pull);
      await f.advance(4 * HOUR - 120_000);
      await f.settle();
      expect(await told(pull)).toBe(0);
      await f.advance(180_000);
      await f.settle();
      expect(await f.planOf(7401)).toMatchObject({ phase: "human-wait", wait: "expired" });
      expect(f.github.labelsOf(7401)).toEqual(["state:needs-help"]);
      await later(f, 12 * HOUR);
      expect([await told(pull), fires(f, 7401).length]).toEqual([1, 0]);

      extra(f, pull, "success");
      await ended(f, pull);
      expect(await f.planOf(7401)).toMatchObject({ phase: "human-driven", wait: null });
      expect(f.github.labelsOf(7401)).toEqual([]);
    },
  );

  let ids = 74_050;

  /** 見直しが読むチェックが終わった Webhook */
  async function named(f: Factory, pull: FakePull, name: string, conclusion: string) {
    const id = ++ids;
    const at = new Date(f.now).toISOString();
    const side = { repo: { full_name: FAKE_REPOSITORY } };
    const slug = name === "pullfrog-approval" ? "pullfrog" : "github-actions";
    const head = { ...side, ref: pull.ref, sha: pull.sha };
    const check_run = {
      id,
      name,
      status: "completed",
      conclusion,
      head_sha: pull.sha,
      started_at: at,
      completed_at: at,
      app: { slug },
      pull_requests: [{ number: pull.number, head, base: { ...side, ref: "main" } }],
    };
    const repository = { full_name: FAKE_REPOSITORY };
    await f.webhook({
      event: "check_run",
      payload: { action: "completed", check_run, repository },
    });
    await f.settle();
  }

  it("設定の名前とレビュー役のチェックも、毎時の突き合わせを待たずに、落ちたら数え始め、通れば解く", async () => {
    const f = await Factory.create("live");
    const pull = await opened(f, 7405);
    await f.settle();
    checks(f, pull.sha, "failure", "success");
    await named(f, pull, "check", "failure");
    await f.advance(4 * HOUR);
    await f.settle();
    expect(await f.planOf(7405)).toMatchObject({ phase: "human-wait", wait: "expired" });
    checks(f, pull.sha, "success", "pending");
    await named(f, pull, "check", "success");
    expect(await f.planOf(7405)).toMatchObject({ wait: "expired" });
    checks(f, pull.sha, "success");
    await named(f, pull, "pullfrog-approval", "success");
    expect(await f.planOf(7405)).toMatchObject({ phase: "human-driven", wait: null });
    expect([await told(pull), fires(f, 7405).length]).toEqual([1, 0]);
  });

  it("列に入っている間は知らせず、外れた出来事で見直して知らせる", async () => {
    const f = await Factory.create("live");
    const pull = await opened(f, 7404);
    await f.settle();
    extra(f, pull, "failure", true);
    await ended(f, pull);
    await later(f, 9 * HOUR);
    await later(f, 9 * HOUR);
    expect([await told(pull), f.github.labelsOf(7404)]).toEqual([0, []]);
    const left = f.github.checks.get(pull.sha) ?? [];
    f.github.checks.set(
      pull.sha,
      left.map((c) => ({ ...c, status: "completed", conclusion: c.conclusion ?? "neutral" })),
    );
    await deliver(f, pull, "unlabeled");
    await f.settle();
    expect(await f.planOf(7404)).toMatchObject({ phase: "human-wait", wait: "expired" });
  });

  it("チェックが 1 つも終わらなくても、next:human を外した後でも、毎時の突き合わせを待たずに数え始める", async () => {
    const f = await Factory.create("live");
    checks(f, SHA(7407), "pending");
    await opened(f, 7407);
    checks(f, SHA(7408), "failure");
    f.github.labels.set(7408, new Set(["next:human"]));
    const freed = await opened(f, 7408);
    await f.settle();
    await f.advance(9 * HOUR);
    expect(await f.planOf(7407)).toMatchObject({ phase: "human-wait", wait: "expired" });
    expect(await told(freed)).toBe(0);
    f.github.labels.set(7408, new Set());
    await deliver(f, freed, "unlabeled");
    await f.advance(5 * HOUR);
    await f.settle();
    expect(await f.planOf(7408)).toMatchObject({ phase: "human-wait", wait: "expired" });
  });

  it("全部通った PR・next:human の PR では知らせず、台帳にも載せない", async () => {
    const f = await Factory.create("live");
    checks(f, SHA(7402), "success");
    const green = await opened(f, 7402);
    f.github.labels.set(7403, new Set(["next:human"]));
    const human = await opened(f, 7403);
    await f.settle();
    extra(f, green, "success");
    extra(f, human, "failure");
    for (const pull of [green, human]) await ended(f, pull);
    await later(f, 9 * HOUR);
    await later(f, 9 * HOUR);
    for (const pull of [green, human]) {
      expect(await told(pull)).toBe(0);
      expect(await f.planOf(pull.number)).toBeUndefined();
    }
  });
});
