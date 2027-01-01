/**
 * 承認の取り消し・期限切れと「レビューする対象」の変更で、開いている PR の承認の要否をすぐに判定し直す道。管理画面の API と
 * 毎時の突き合わせから、本体の Worker の `POST /recheck`・キュー・チェックの書き込みまで通す。GitHub は偽物で、名前はどれも作り物
 */
import { createExecutionContext, createMessageBatch, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { Director } from "../../src/director/director.ts";
import { APPROVAL_CHECK_NAME } from "../../src/flow/core/rules.ts";
import worker from "../../src/index.ts";
import { runReconcile } from "../../src/reconcile/reconcile.ts";
import { scopeFor } from "../../src/repository/scope.ts";
import { testAppPem } from "./support/app-key.ts";
import {
  call,
  cleanConsole,
  NOW,
  prepareConsole,
  REPOSITORY,
  seed,
  signIn,
} from "./support/console.ts";
import { Factory } from "./support/factory.ts";
import { clearRecords, rows } from "./support/records.ts";

const APP_ID = 12_345;
const PR = 41;
const HEAD = "a1".repeat(20);
const ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const OTHER = "Acme/Second";
const MINUTE = 60_000;
const EXPIRES = NOW + 30 * MINUTE;
const POLICIES = "/api/accounts/acme/policies";
const MERGE = "/api/accounts/acme/merge";
const BODY = `区分: 守りを弱める — 検査を外す\n方針: ${ID} の範囲内 — a\n\nCloses #7`;

class Scene {
  readonly f: Factory;
  /** 書かれた承認のチェックの答え */
  readonly runs: { conclusion: string; summary: string }[] = [];
  /** GitHub に届いた要求の、リポジトリの名前 */
  readonly touched = new Set<string>();
  /** 本体の Worker に届いた要求のパス */
  readonly knocked: string[] = [];
  listing = 200;
  down = false;

  constructor(f: Factory) {
    this.f = f;
    const rest = f.github.fetch;
    f.github.fetch = async (input, init) => {
      const request = new Request(input, init);
      return (await this.answer(request.clone())) ?? rest(request);
    };
  }

  private answer(request: Request): Response | Promise<Response> | null {
    const [, repository, path] =
      /^\/repos\/([^/]+\/[^/]+)(\/.*)$/u.exec(new URL(request.url).pathname) ?? [];
    if (repository !== undefined) this.touched.add(repository);
    if (request.url.endsWith("/graphql")) return Response.json(this.pull());
    if (path === "/pulls") return this.list();
    if (path === `/commits/${HEAD}/check-runs`) return Response.json({ check_runs: this.last() });
    if (path?.startsWith("/compare/") === true)
      return Response.json({ merge_base_commit: { sha: HEAD }, files: [] });
    return path === "/check-runs" ? this.record(request) : null;
  }

  private list(): Response {
    return this.listing === 200
      ? Response.json([{ number: PR, head: { sha: HEAD } }])
      : new Response(null, { status: this.listing });
  }

  private async record(request: Request): Promise<Response> {
    const { name, conclusion, output } = await request.json<{
      name: string;
      conclusion: string;
      output: { summary: string };
    }>();
    // 毎時の突き合わせは、checks-passed も書く（checks-passed.test.ts）
    if (name === APPROVAL_CHECK_NAME) this.runs.push({ conclusion, summary: output.summary });
    return Response.json({}, { status: 201 });
  }

  private last(): object[] {
    return this.runs.slice(-1).map(({ conclusion, summary }) => ({
      name: APPROVAL_CHECK_NAME,
      head_sha: HEAD,
      conclusion,
      output: { summary },
      app: { id: APP_ID },
    }));
  }

  private pull(): unknown {
    const own = {
      number: PR,
      state: "OPEN",
      isCrossRepository: false,
      headRefOid: HEAD,
      headRefName: "topic",
      baseRefName: "main",
      body: BODY,
      userContentEdits: { totalCount: 0, nodes: [] },
      closingIssuesReferences: { totalCount: 0, nodes: [] },
    };
    const commit = { oid: HEAD, associatedPullRequests: { totalCount: 1, nodes: [own] } };
    const pullRequest = { ...own, commits: { nodes: [{ commit }] } };
    return { data: { repository: { pullRequest } } };
  }

  get conclusions(): string[] {
    return this.runs.map(({ conclusion }) => conclusion);
  }

  knock(repository = REPOSITORY): Promise<Response> {
    const url = `https://worker.example/r/${repository}/recheck`;
    const request = new Request(url, { method: "POST", body: "{}" });
    return worker.fetch(request as never, this.f.workerEnv(), createExecutionContext());
  }

  /** 管理画面の Worker から本体の Worker への口 */
  private readonly into = ((input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    this.knocked.push(new URL(request.url).pathname);
    if (this.down) throw new Error("届かない（試験）");
    return worker.fetch(request as never, this.f.workerEnv(), createExecutionContext());
  }) as typeof fetch;

  async save(path: string, method: string, body: object): Promise<Record<string, unknown>> {
    const now = Date.now();
    const who = await signIn("code-lead", undefined, { now });
    const response = await call(path, { ...who, method, body, now, fetch: this.into });
    expect(response.status).toBe(200);
    return response.json();
  }

  revoke = () => this.save(POLICIES, "DELETE", { id: ID });
  retarget = (change: { target: string; shown: string; per_day: number | null }) =>
    this.save(MERGE, "PUT", {
      repository: REPOSITORY,
      ...change,
      limits_checked: true,
      shown_per_day: null,
    });

  /** 積まれた依頼のうち、時刻の来たものを、本物の受け手に、無くなるまで渡す */
  async drain(): Promise<string[]> {
    const { statusQueue } = this.f;
    for (;;) {
      const all = statusQueue.splice(0);
      const due = all.filter(({ notBefore }) => notBefore <= Date.now());
      statusQueue.push(...all.filter(({ notBefore }) => notBefore > Date.now()));
      if (due.length === 0) return this.conclusions;
      const messages = due.map(({ id, body, attempts }) => ({
        id,
        body,
        attempts,
        timestamp: new Date(),
      }));
      const batch = createMessageBatch("routines-metrics-github-sync", messages);
      await worker.queue(batch, this.f.workerEnv());
    }
  }

  async hourly(): Promise<string[]> {
    const scoped = await scopeFor(this.f.workerEnv(), REPOSITORY);
    if (scoped === null) throw new Error("台帳に無い（試験）");
    await runReconcile(scoped, this.f.github.fetch);
    return this.drain();
  }
}

const settle = (settings: object, mode = "live") =>
  env.DB.prepare("UPDATE repositories SET mode = ?, settings = ? WHERE repository = ?")
    .bind(mode, JSON.stringify(settings), REPOSITORY)
    .run();

let scene: Scene;
beforeAll(prepareConsole);
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
  await seed();
  const f = await Factory.create("live");
  vi.setSystemTime(NOW);
  f.extraVars = {
    GITHUB_APP_ID: String(APP_ID),
    GITHUB_APP_PRIVATE_KEY: await testAppPem(),
  };
  scene = new Scene(f);
  vi.stubGlobal("fetch", f.github.fetch);
  await settle({ MERGE_MODE: "high-risk" });
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO repositories (repository, mode, settings, updated_at) VALUES (?, 'live', ?, 0)",
    ).bind(OTHER, '{"MERGE_MODE":"high-risk"}'),
    env.DB.prepare(
      `INSERT INTO worker_status (account, facts, checked_at)
       VALUES ('acme', '{"url":"https://worker.example"}', 0)`,
    ),
    env.DB.prepare(
      `INSERT INTO policy_approvals (id, repository, issue, text, approved_by, approved_at, expires_at)
       VALUES (?, ?, 7, 'a', 'dev-a', 0, ?)`,
    ).bind(ID, REPOSITORY.toLowerCase(), EXPIRES),
  ]);
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  await env.DB.exec("DELETE FROM review_target_changes");
  await env.DB.exec("DELETE FROM auto_start_changes");
  await env.DB.exec("DELETE FROM repositories");
  await cleanConsole();
});

describe("管理画面の変更の後の判定し直し", () => {
  it("承認を取り消すと、毎時を待たずに、そのリポジトリの PR だけを待つ側に戻す", async () => {
    expect(await scene.hourly()).toEqual(["success"]);
    scene.touched.clear();
    expect(await scene.revoke()).toMatchObject({ revoked: true });
    expect(scene.knocked).toEqual([`/r/${REPOSITORY}/recheck`]);
    expect(await scene.drain()).toEqual(["success", "neutral"]);
    expect([...scene.touched]).toEqual([REPOSITORY]);
  });

  it("新しい案の承認で前の承認が外れたときも、判定し直す", async () => {
    expect(await scene.hourly()).toEqual(["success"]);
    await env.DB.prepare(
      `INSERT INTO policy_proposals (repository, comment_id, issue, text, author, updated_at)
       VALUES (?, 1, 7, 'b', 'someone', 0)`,
    )
      .bind(REPOSITORY)
      .run();
    const answer = await scene.save(POLICIES, "POST", {
      repository: REPOSITORY,
      issue: 7,
      text: "b",
    });
    expect(new Set(Object.keys(answer))).toEqual(
      new Set(["approved", "commented", "expires_at", "id"]),
    );
    expect(scene.knocked).toContain(`/r/${REPOSITORY}/recheck`);
    expect(await scene.drain()).toEqual(["success", "neutral"]);
  });

  it("「レビューする対象」を替えると、毎時を待たずに、今の値の答えにする", async () => {
    expect(await scene.hourly()).toEqual(["success"]);
    await scene.retarget({ target: "behavior", shown: "high-risk", per_day: null });
    expect(scene.knocked, "狭めただけなら、Issue は見直さない").toEqual([
      `/r/${REPOSITORY}/recheck`,
    ]);
    expect(await scene.drain()).toEqual(["success", "neutral"]);
    vi.setSystemTime(Date.now() + 1);
    await scene.retarget({ target: "high-risk", shown: "behavior", per_day: 20 });
    expect(scene.knocked).toContain(`/r/${REPOSITORY}/starts`);
    expect(await scene.drain()).toEqual(["success", "neutral", "success"]);
  });

  it("本体の Worker に届かない・積めない・GitHub を読めないときも保存は成功し、毎時の判定し直しが拾う", async () => {
    const breaks: [() => void, () => void][] = [
      [() => (scene.down = true), () => (scene.down = false)],
      [() => (scene.f.queueDown = true), () => (scene.f.queueDown = false)],
      [() => (scene.listing = 502), () => (scene.listing = 200)],
    ];
    for (const [broken, mended] of breaks) {
      await env.DB.exec("UPDATE policy_approvals SET revoked_at = NULL");
      scene.runs.length = 0;
      expect(await scene.hourly()).toEqual(["success"]);
      broken();
      vi.setSystemTime(Date.now() + 1);
      expect(await scene.revoke()).toMatchObject({ revoked: true });
      expect(await scene.drain()).toEqual(["success"]);
      mended();
      expect(await scene.hourly()).toEqual(["success", "neutral"]);
    }
    expect(await rows("SELECT id FROM policy_approvals WHERE revoked_at IS NULL")).toEqual([]);
  });
});

describe("承認の期限切れの後の判定し直し", () => {
  const at = (time: number) => {
    vi.setSystemTime(time);
    return scene.drain();
  };
  const sweeps = () =>
    scene.f.statusQueue.filter(({ body }) => (body as { kind: string }).kind === "approval-sweep");

  it("期限が切れると、毎時を待たずに、そのリポジトリの PR だけを待つ側に戻す", async () => {
    expect(await scene.hourly()).toEqual(["success"]);
    scene.touched.clear();
    expect(await at(EXPIRES - 1), "期限の前").toEqual(["success"]);
    expect([...scene.touched]).toEqual([]);
    expect(await at(EXPIRES + MINUTE)).toEqual(["success", "neutral"]);
    expect([...scene.touched]).toEqual([REPOSITORY]);
  });

  it("期限の前に取り消していても、二重に書かない", async () => {
    expect(await scene.hourly()).toEqual(["success"]);
    await scene.revoke();
    expect(await scene.drain()).toEqual(["success", "neutral"]);
    expect(sweeps()).toHaveLength(1);
    expect(await at(EXPIRES + MINUTE)).toEqual(["success", "neutral"]);
    expect(sweeps()).toEqual([]);
  });

  it("次の回までに切れない承認・取り消した承認・ほかのリポジトリの承認・型を選んでいない間は積まない", async () => {
    const cases: [string, string, object?][] = [
      ["先に切れる", `expires_at = ${NOW + 71 * MINUTE}`],
      ["もう切れた", `expires_at = ${NOW}`],
      ["取り消した", "revoked_at = 1"],
      ["ほかのリポジトリ", `repository = '${OTHER.toLowerCase()}'`],
      ["型を選んでいない", "issue = 7", {}],
    ];
    const before = `repository = '${REPOSITORY.toLowerCase()}', revoked_at = NULL, expires_at = ${EXPIRES}`;
    for (const [name, change, settings] of cases) {
      await env.DB.exec(`UPDATE policy_approvals SET ${before}`);
      await env.DB.exec(`UPDATE policy_approvals SET ${change}`);
      await settle(settings ?? { MERGE_MODE: "high-risk" });
      await scene.hourly();
      expect(sweeps(), name).toEqual([]);
    }
  });

  it("積めない・承認を読めないときも突き合わせは続き、期限の後の毎時の判定し直しが拾う", async () => {
    expect(await scene.hourly()).toEqual(["success"]);
    scene.f.statusQueue.length = 0;
    scene.f.queueDown = true;
    await scene.hourly();
    scene.f.queueDown = false;
    await env.DB.exec("ALTER TABLE policy_approvals RENAME TO policy_approvals_away");
    try {
      await scene.hourly();
    } finally {
      await env.DB.exec("ALTER TABLE policy_approvals_away RENAME TO policy_approvals");
    }
    expect(sweeps()).toEqual([]);
    scene.runs.length = 0;
    expect(await scene.hourly()).toEqual(["success"]);
    scene.f.statusQueue.length = 0;
    vi.setSystemTime(EXPIRES + MINUTE);
    expect(await scene.hourly()).toEqual(["success", "neutral"]);
  });

  it("積んだ後に影か止め札にすると、書かない", async () => {
    for (const mode of ["shadow", "paused"]) {
      vi.setSystemTime(NOW);
      await settle({ MERGE_MODE: "high-risk" });
      scene.runs.length = 0;
      expect(await scene.hourly(), mode).toEqual(["success"]);
      await settle({ MERGE_MODE: "high-risk" }, mode);
      expect(await at(EXPIRES + MINUTE), mode).toEqual(["success"]);
      expect(sweeps(), mode).toEqual([]);
    }
  });
});

describe("POST /recheck", () => {
  const queued = async (repository?: string) => {
    const response = await scene.knock(repository);
    return [response.status, (await response.json<{ queued?: boolean }>()).queued];
  };

  it("1 つの変更につき 1 回だけ積み、変更の無いリポジトリでは積まない", async () => {
    expect(await queued(), "変更が無い").toEqual([200, false]);
    await scene.revoke();
    expect(scene.f.statusQueue).toHaveLength(1);
    expect(await queued(), "もう積んだ変更").toEqual([200, false]);
    expect(await queued(OTHER), "ほかのリポジトリの変更").toEqual([200, false]);
    expect(scene.f.statusQueue).toHaveLength(1);
  });

  it("オーケストレーターを作り直しても、もう積んだ変更と、それより古い変更は取らない", async () => {
    const take = (at: number) =>
      runInDurableObject(scene.f.stub, (instance: Director) => instance.takeApprovalChange(at));
    expect(await take(NOW)).toBe(true);
    await scene.f.restart();
    expect(await take(NOW)).toBe(false);
    expect(await take(NOW - 1)).toBe(false);
    expect(await take(NOW + 1)).toBe(true);
  });

  it("積んだ後に影か止め札にすると、書かない", async () => {
    for (const mode of ["shadow", "paused"]) {
      await settle({ MERGE_MODE: "high-risk" });
      vi.setSystemTime(Date.now() + 1);
      await env.DB.prepare("UPDATE policy_approvals SET revoked_at = ?").bind(Date.now()).run();
      expect(await queued(), mode).toEqual([200, true]);
      await settle({ MERGE_MODE: "high-risk" }, mode);
      expect(await scene.drain(), mode).toEqual([]);
    }
  });

  it("影・止め札・型を選んでいない間は積まない", async () => {
    await env.DB.exec("UPDATE policy_approvals SET revoked_at = 1");
    for (const [settings, mode] of [
      [{ MERGE_MODE: "high-risk" }, "shadow"],
      [{ MERGE_MODE: "high-risk" }, "paused"],
      [{}, "live"],
    ] as const) {
      await settle(settings, mode);
      expect(await queued(), mode).toEqual([200, false]);
    }
    await settle({ MERGE_MODE: "high-risk" });
    expect(await queued()).toEqual([200, true]);
  });
});
