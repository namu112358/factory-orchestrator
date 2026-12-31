/**
 * 名前の設定を、Worker の口で確かめる。設定は任意の環境変数（無ければ既定）。
 */
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Delivery } from "../../src/director/contract.ts";
import { handleClaim } from "../../src/dispatch/routine.ts";
import { promiseOf } from "../../src/flow/core/promise.ts";
import worker from "../../src/index.ts";
import { handleGithub } from "../../src/ingest/ingest.ts";
import { Factory } from "./support/factory.ts";
import { issueLabel, pullRepos } from "./support/inputs.ts";
import { GO } from "./support/plan-flow.ts";
import { clearRecords } from "./support/records.ts";

const URL_BASE = "https://worker.example";

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  await clearRecords();
});

afterEach(() => {
  vi.useRealTimers();
});

/** 人ごとのブランチの形・PR を作るアカウント・元のブランチ・CI のチェックの名前を替えた値 */
const NAMED = {
  ISSUE_BRANCH: "{login}/issue-{issue}",
  ROUTINE_PR_AUTHOR: "factory-bot",
  BASE_BRANCH: "probe/setup",
  CI_CHECK_NAMES: "ci-summary",
};
const named = { ...env, ...NAMED };

/**
 * 合図のラベルを付け、実装の回 1 を起動する（まだ取られていない）。owner を渡すと、その人が合図を付けた（回の持ち主になる。
 * 作り物のログイン名）。渡さなければ、付けた人も Issue を作った人も分からない Webhook にする
 */
async function seed(f: Factory, issue: number, owner?: string) {
  f.github.labels.set(issue, new Set(GO));
  const w = issueLabel(issue, "next:implement", f.now);
  const payload = w.payload as Record<string, unknown> & {
    issue: Record<string, unknown>;
  };
  if (owner) {
    f.github.issueAssignees.set(issue, [owner]);
    payload.sender = { login: owner };
    payload.issue.user = { login: owner };
  } else {
    delete payload.sender;
    delete payload.issue.user;
  }
  await f.webhook(w);
  await f.settle();
  expect(await f.planOf(issue)).toMatchObject({ phase: "implement-wait", run: 1 });
}

const claimRequest = (issue: number) =>
  new Request(`${URL_BASE}/claim`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${env.ROUTINE_CLAIM_KEY}`,
    },
    body: JSON.stringify({ issue, run: 1 }),
  });

/** 名前の設定を替えた試験のオーケストレーター */
async function namedFactory(extra: Record<string, string> = {}): Promise<Factory> {
  const f = await Factory.create("live");
  f.extraVars = { ...NAMED, ...extra };
  return f;
}

describe("/claim の答えのブランチと向き先", () => {
  it("既定: claude/issue-<番号> と main", async () => {
    const f = await Factory.create("live");
    await seed(f, 12101, "dev-a");
    const ctx = createExecutionContext();
    const response = await worker.fetch(
      claimRequest(12101) as Request<unknown, IncomingRequestCfProperties>,
      f.workerEnv(),
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(await response.json()).toMatchObject({
      claimed: true,
      issue: 12101,
      branch: "claude/issue-12101",
      base: "main",
    });
  });

  it("設定を替えると、設定の形（ログイン名は回の持ち主。PR を作るアカウントではない）と向き先", async () => {
    const f = await namedFactory();
    await seed(f, 12102, "dev-a");
    const response = await handleClaim(claimRequest(12102), f.workerEnv());
    expect(await response.json()).toMatchObject({
      claimed: true,
      issue: 12102,
      branch: "dev-a/issue-12102",
      base: "probe/setup",
    });
  });

  it("PR を作るアカウントが bot（[bot] 付き）でも、ブランチの名前は壊れない（Issue #125）", async () => {
    const f = await namedFactory({
      ISSUE_BRANCH: "{login}/issue-{issue},claude/issue-{issue}",
      ROUTINE_PR_AUTHOR: "factory-bot[bot]",
    });
    await seed(f, 12103, "dev-b");
    expect(await (await handleClaim(claimRequest(12103), f.workerEnv())).json()).toMatchObject({
      branch: "dev-b/issue-12103",
    });
    // 持ち主が分からなければ（担当者が bot だけ）、{login} を含まない形
    f.github.issueAssignees.set(12104, ["helper[bot]"]);
    await seed(f, 12104);
    expect(await (await handleClaim(claimRequest(12104), f.workerEnv())).json()).toMatchObject({
      branch: "claude/issue-12104",
    });
  });

  it("開いている PR があれば、その PR のブランチを返す（直しの回が、今ある PR を探せる。Issue #125）", async () => {
    const f = await namedFactory();
    await seed(f, 12105, "dev-a");
    // 台帳が知っている、作り直しのブランチの PR（PR を開いた Webhook）
    const { headRepo } = pullRepos();
    const at = new Date(f.now).toISOString();
    await f.webhook({
      event: "pull_request",
      payload: {
        action: "opened",
        pull_request: {
          number: 812105,
          created_at: at,
          updated_at: at,
          closed_at: null,
          merged: false,
          merged_at: null,
          head: { ref: "dev-c/issue-12105-r2", sha: "c".repeat(40), repo: headRepo },
          base: { ref: "probe/setup", repo: { id: 1, full_name: "owner/repo" } },
        },
        sender: { login: "dev-c" },
      },
    });
    expect(await (await handleClaim(claimRequest(12105), f.workerEnv())).json()).toMatchObject({
      branch: "dev-c/issue-12105-r2",
    });
  });
});

const encoder = new TextEncoder();
async function sign(body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(env.GITHUB_WEBHOOK_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(body)));
  return `sha256=${Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

let seq = 0;
async function githubRequest(event: string, payload: unknown) {
  const body = JSON.stringify(payload);
  const delivery = `naming-${Date.now()}-${++seq}`;
  const request = new Request(`${URL_BASE}/github`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-event": event,
      "x-github-delivery": delivery,
      "x-hub-signature-256": await sign(body),
    },
    body,
  });
  return { request, delivery };
}

const REPO = { id: 1, full_name: "owner/repo" };
const opened = (pr: number, ref: string, headRepo = REPO) => ({
  action: "opened",
  pull_request: {
    number: pr,
    state: "open",
    draft: true,
    user: { login: "dev-a" },
    head: { ref, sha: "a".repeat(40), repo: headRepo },
    base: { ref: "probe/setup", repo: REPO },
  },
  sender: { login: "dev-a" },
});

/** 受け口がオーケストレーターへ渡した出来事を控える env（オーケストレーターには届けない） */
const handed: Delivery[] = [];
const capturing = (base: Env): Env => ({
  ...base,
  DIRECTOR: {
    getByName: () => ({
      receive: (d: Delivery) =>
        promiseOf(() => {
          handed.push(d);
          return { duplicate: false, accepted: true };
        }),
    }),
  } as unknown as Env["DIRECTOR"],
});
const delivered = (delivery: string) => handed.find((d) => d.deliveryId === delivery);
const fact = async (delivery: string) =>
  JSON.parse(
    (await env.DB.prepare("SELECT fact FROM github_events WHERE delivery_id = ?")
      .bind(delivery)
      .first<{ fact: string }>())!.fact,
  ) as Record<string, unknown>;

describe("POST /github（設定を替えたとき）", () => {
  it("<ログイン名>/issue-<番号>-r2 の PR は、その Issue の PR として番の出来事になり、事実にログイン名を残す", async () => {
    const { request, delivery } = await githubRequest(
      "pull_request",
      opened(9101, "dev-a/issue-12103-r2"),
    );
    expect((await handleGithub(request, capturing(named))).status).toBe(200);
    expect(delivered(delivery)).toMatchObject({ issue: 12103, event: { type: "pr-opened" } });
    expect(await fact(delivery)).toMatchObject({
      issue: 12103,
      headRef: "dev-a/issue-12103-r2",
      branchLogin: "dev-a",
      branchRemake: 2,
    });
  });

  it("既定の設定では、人ごとの形の PR は番を動かさない（事実だけを残す）", async () => {
    const { request, delivery } = await githubRequest(
      "pull_request",
      opened(9102, "dev-a/issue-12104"),
    );
    expect((await handleGithub(request, capturing(env))).status).toBe(200);
    expect(delivered(delivery)).toMatchObject({ issue: 0, event: null });
    expect(await fact(delivery)).toMatchObject({ issue: null });
  });

  it("fork の PR は、設定を替えても番を動かさない", async () => {
    const { request, delivery } = await githubRequest(
      "pull_request",
      opened(9103, "dev-a/issue-12105", { id: 2, full_name: "stranger/repo" }),
    );
    expect((await handleGithub(request, capturing(named))).status).toBe(200);
    expect(delivered(delivery)).toMatchObject({ issue: 0, event: null });
    const row = await env.DB.prepare("SELECT ignored FROM github_events WHERE delivery_id = ?")
      .bind(delivery)
      .first<{ ignored: string | null }>();
    expect(row?.ignored).toBe("fork");
  });
});
