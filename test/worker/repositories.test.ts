// 同じコードをリポジトリごとに分けて配り、D1 は 1 つを共有する（migrations/0025_repository.sql・docs/design/repositories.md）。
// 作り物の 2 つのリポジトリの記録が、同じ D1 にぶつからずに入ること・受け箱の渡し直しが自分の行だけを渡すことを
// 確かめる。リポジトリの名前は作り物。
import { createMessageBatch } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { pullStatement, runStatement } from "../../src/director/records.ts";
import { forwardPending, inboxStatement } from "../../src/ingest/forward.ts";
import { recordRejection, rejectJson } from "../../src/ingest/rejection.ts";
import { handleSlackBatch, SLACK_QUEUE_NAME, type SlackEnv } from "../../src/slack/slack.ts";

const A = "fake-owner-a/app";
const B = "fake-owner-b/app";
const T = Date.UTC(2031, 2, 3, 4, 0);
const envOf = (repository: string) => ({ ...env, GITHUB_REPOSITORY: repository }) as Env;

const rows = async <T = Record<string, unknown>>(
  db: D1Database,
  sql: string,
  ...binds: unknown[]
): Promise<T[]> =>
  (
    await db
      .prepare(sql)
      .bind(...binds)
      .all<T>()
  ).results;

// 0029_rest_notice.sql が slack_notices_single を作り直すので、名前の順で当てた後に 1 つも残らないことを見る
const singleIndexes = (db: D1Database) =>
  rows(db, "SELECT name FROM sqlite_master WHERE type = 'index' AND name GLOB '*_single'");

describe("2 つのリポジトリの記録（同じ D1・migrations/ をすべて当てた後）", () => {
  it("移る間の一意の索引が 1 つも残らない", async () => {
    expect(await singleIndexes(env.DB)).toEqual([]);
  });

  it("同じ Issue・回・PR・配送の ID・知らせの ID・分の記録が、リポジトリごとに別の行で入り、相手の行を書き換えない", async () => {
    const issue = 4101;
    const pr = 4111;
    const sha = "a".repeat(40);

    // 回: 両方に同じ (issue, run) を書き、A だけを終える
    await env.DB.batch([
      runStatement(env.DB, A, { issue, run: 1, job: "implement", requestedAt: T }),
      runStatement(env.DB, B, { issue, run: 1, job: "fix", requestedAt: T + 1 }),
    ]);
    await runStatement(env.DB, A, {
      issue,
      run: 1,
      endedAt: T + 2,
      endKind: "done",
      outcome: "pr-created",
    }).run();
    expect(
      await rows(
        env.DB,
        "SELECT repository, job, requested_at, end_kind FROM runs WHERE issue = ? ORDER BY repository",
        issue,
      ),
    ).toEqual([
      { repository: A, job: "implement", requested_at: T, end_kind: "done" },
      { repository: B, job: "fix", requested_at: T + 1, end_kind: null },
    ]);

    // PR と PR の版: 同じ番号・同じ commit
    const pull = (repository: string, author: string) =>
      pullStatement(env.DB, repository, {
        kind: "pull",
        fact: {
          kind: "pull",
          pr,
          issue,
          headRef: `claude/issue-${issue}`,
          headSha: sha,
          author,
          open: true,
          openedAt: T,
          readyAt: null,
          mergedAt: null,
          closedAt: null,
          mergeSha: null,
          additions: 1,
          deletions: 0,
          changedFiles: 1,
          updatedAt: T,
        },
      });
    const revision = (repository: string, run: number) =>
      pullStatement(env.DB, repository, {
        kind: "revision",
        pr,
        sha,
        seq: 1,
        issue,
        run,
        additions: 1,
        deletions: 0,
        changedFiles: 1,
        firstSeenAt: T,
      });
    await env.DB.batch([pull(A, "maker-a"), pull(B, "maker-b"), revision(A, 1), revision(B, 2)]);
    expect(
      await rows(
        env.DB,
        "SELECT repository, author FROM pull_requests WHERE pr = ? ORDER BY repository",
        pr,
      ),
    ).toEqual([
      { repository: A, author: "maker-a" },
      { repository: B, author: "maker-b" },
    ]);
    expect(
      await rows(
        env.DB,
        "SELECT repository, run FROM review_rounds WHERE pr = ? ORDER BY repository",
        pr,
      ),
    ).toEqual([
      { repository: A, run: 1 },
      { repository: B, run: 2 },
    ]);

    // 受け箱: Issue の番号から作る配送の ID（突き合わせ・生存の知らせ）が同じでも、両方入る
    const deliveryId = `reconcile:${T}:${issue}:missing-label`;
    const inserted = await env.DB.batch([
      inboxStatement(envOf(A), deliveryId, { issue, event: null }, T),
      inboxStatement(envOf(B), deliveryId, { issue, event: null }, T),
    ]);
    expect(inserted.map((r) => r.meta.changes)).toEqual([1, 1]);

    // 断ったリクエスト: 同じ分・口・理由でも、リポジトリごとに数える
    const request = () => new Request("https://worker.example/claim", { method: "POST" });
    for (const repository of [A, B, A]) {
      await recordRejection(
        envOf(repository),
        request(),
        rejectJson("鍵が違います", 401, "bad-key"),
        T,
      );
    }
    expect(
      await rows(
        env.DB,
        "SELECT repository, count FROM rejected_requests WHERE minute = ? ORDER BY repository",
        T,
      ),
    ).toEqual([
      { repository: A, count: 2 },
      { repository: B, count: 1 },
    ]);

    // Slack の毎時のまとめ: ID は時間帯から作るので同じ。影なので送らずに 1 行ずつ残す
    const digest = {
      kind: "digest",
      id: `digest:${T}`,
      at: T,
      count: 1,
      groups: [
        { login: "someone", total: 1, items: [{ issue, title: "t", reason: "help", since: T }] },
      ],
    };
    for (const repository of [A, B]) {
      const batch = createMessageBatch(SLACK_QUEUE_NAME, [
        { id: `m-${repository}`, timestamp: new Date(T), body: digest, attempts: 1 },
      ]);
      await handleSlackBatch(batch, {
        ...envOf(repository),
        DIRECTOR_MODE: "shadow",
      } as SlackEnv);
    }
    expect(
      await rows(
        env.DB,
        "SELECT repository, result, detail FROM slack_notices WHERE id = ? ORDER BY repository",
        digest.id,
      ),
    ).toEqual([
      { repository: A, result: "skipped", detail: "not-live" },
      { repository: B, result: "skipped", detail: "not-live" },
    ]);
  });

  it("受け箱の渡し直しは、自分のリポジトリ（GITHUB_REPOSITORY）の行だけをオーケストレーターに渡す", async () => {
    // vitest.config.ts の値（wrangler.jsonc の仮の値 "" の型なので、文字列として読む）
    const mine: string = env.GITHUB_REPOSITORY;
    const other = mine === A ? B : A;
    const id = `shared-delivery-${T}`;
    const event = { type: "ready", at: T };
    await env.DB.batch([
      inboxStatement(envOf(mine), id, { issue: 4201, event: event as never }, T),
      inboxStatement(envOf(other), id, { issue: 4202, event: event as never }, T),
    ]);
    await forwardPending(env);
    expect(
      await rows(
        env.DB,
        `SELECT repository, issue, forwarded_at IS NOT NULL AS forwarded FROM director_inbox
         WHERE delivery_id = ? ORDER BY issue`,
        id,
      ),
    ).toEqual([
      { repository: mine, issue: 4201, forwarded: 1 },
      { repository: other, issue: 4202, forwarded: 0 },
    ]);
  });
});
