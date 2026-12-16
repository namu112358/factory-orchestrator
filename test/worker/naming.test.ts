/**
 * 名前の設定（Issue #121）を、Worker の口で確かめる。設定は任意の環境変数（無ければ既定）。
 */
import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { DIRECTOR_NAME } from "../../src/director.ts";
import { handleGithub } from "../../src/ingest.ts";
import { handleClaim } from "../../src/routine.ts";

const URL_BASE = "https://worker.example";
const main = () => env.DIRECTOR.getByName(DIRECTOR_NAME);

/** 人ごとのブランチの形・PR を作るアカウント・元のブランチ・CI のチェックの名前を替えた env */
const named = Object.assign({}, env, {
  ISSUE_BRANCH: "{login}/issue-{issue}",
  ROUTINE_PR_AUTHOR: "factory-bot",
  BASE_BRANCH: "main",
  CI_CHECK_NAMES: "ci-summary",
});

/**
 * 指揮 main に、関門を通った直後（AI の番・回 1・まだ取られていない）の Issue を置く。owner を渡すと、その人を回の持ち主にする
 * （作り物のログイン名）
 */
async function seed(issue: number, owner?: string) {
  await runInDurableObject(main(), (_instance, state) => {
    state.storage.sql.exec(
      `INSERT INTO issues (issue, turn, deadline, expired, run, claimed, waiting_since)
       VALUES (?, 'ai', ?, 0, 1, 0, NULL)`,
      issue,
      Date.now() + 15 * 60_000,
    );
    if (owner) {
      state.storage.sql.exec(
        "INSERT INTO issue_owners (issue, run_owner) VALUES (?, ?)",
        issue,
        owner,
      );
    }
  });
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

describe("/claim の答えのブランチと向き先", () => {
  it("既定: claude/issue-<番号> と probe/setup", async () => {
    await seed(12101);
    const response = await exports.default.fetch(claimRequest(12101));
    expect(await response.json()).toMatchObject({
      claimed: true,
      issue: 12101,
      branch: "claude/issue-12101",
      base: "probe/setup",
    });
  });

  it("設定を替えると、設定の形（ログイン名は回の持ち主。PR を作るアカウントではない）と向き先", async () => {
    await seed(12102, "dev-a");
    const response = await handleClaim(claimRequest(12102), named);
    expect(await response.json()).toMatchObject({
      claimed: true,
      issue: 12102,
      branch: "dev-a/issue-12102",
      base: "main",
    });
  });

  it("PR を作るアカウントが bot（[bot] 付き）でも、ブランチの名前は壊れない（Issue #125）", async () => {
    const bot = Object.assign({}, named, {
      ISSUE_BRANCH: "{login}/issue-{issue},claude/issue-{issue}",
      ROUTINE_PR_AUTHOR: "factory-bot[bot]",
    });
    await seed(12103, "dev-b");
    expect(await (await handleClaim(claimRequest(12103), bot)).json()).toMatchObject({
      branch: "dev-b/issue-12103",
    });
    // 持ち主が分からなければ、{login} を含まない形
    await seed(12104);
    expect(await (await handleClaim(claimRequest(12104), bot)).json()).toMatchObject({
      branch: "claude/issue-12104",
    });
  });

  it("開いている PR があれば、その PR のブランチを返す（直しの回が、今ある PR を探せる。Issue #125）", async () => {
    await seed(12105, "dev-a");
    await runInDurableObject(main(), (_instance, state) => {
      state.storage.sql.exec(
        "INSERT INTO pulls (pr, issue, head_sha, open, at, head_ref) VALUES (?, ?, ?, 1, 0, ?)",
        812105,
        12105,
        "c".repeat(40),
        "dev-c/issue-12105-r2",
      );
    });
    expect(await (await handleClaim(claimRequest(12105), named)).json()).toMatchObject({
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
    base: { ref: "main", repo: REPO },
  },
  sender: { login: "dev-a" },
});

const inbox = (delivery: string) =>
  env.DB.prepare("SELECT issue, event, pull FROM director_inbox WHERE delivery_id = ?")
    .bind(delivery)
    .first<{ issue: number; event: string; pull: string | null }>();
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
    expect((await handleGithub(request, named)).status).toBe(200);
    expect(await inbox(delivery)).toMatchObject({ issue: 12103 });
    expect(JSON.parse((await inbox(delivery))!.event)).toMatchObject({ type: "pr-opened" });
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
    expect((await handleGithub(request, env)).status).toBe(200);
    expect(await inbox(delivery)).toMatchObject({ issue: 0, event: "null" });
    expect(await fact(delivery)).toMatchObject({ issue: null });
  });

  it("fork の PR は、設定を替えても番を動かさない", async () => {
    const { request, delivery } = await githubRequest(
      "pull_request",
      opened(9103, "dev-a/issue-12105", { id: 2, full_name: "stranger/repo" }),
    );
    expect((await handleGithub(request, named)).status).toBe(200);
    expect(await inbox(delivery)).toMatchObject({ issue: 0, event: "null" });
    const row = await env.DB.prepare("SELECT ignored FROM github_events WHERE delivery_id = ?")
      .bind(delivery)
      .first<{ ignored: string | null }>();
    expect(row?.ignored).toBe("fork");
  });
});
