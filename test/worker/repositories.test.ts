// 同じコードをリポジトリごとに分けて配り、D1 は 1 つを共有する（migrations/0025_repository.sql・docs/design/repositories.md）。
// 作り物の 2 つのリポジトリの記録が、同じ D1 にぶつからずに入ること・受け箱の渡し直しが自分の行だけを渡すこと・
// マイグレーションの前の行が当てた後も読め、埋める問い合わせで埋まることを確かめる。リポジトリの名前は作り物。
import { applyD1Migrations, createMessageBatch } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import backfill from "../../queries/backfill-repository.sql?raw";
import rebuildRuns from "../../queries/rebuild-runs.sql?raw";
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

/** `;` で区切った文を 1 つずつにする（-- の行は除く） */
const statements = (sql: string) =>
  sql
    .split("\n")
    .filter((line) => !line.startsWith("--"))
    .join("\n")
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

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

describe("マイグレーション 0025 の前の行", () => {
  it("当てた後も読め（リポジトリは ''）、前の版の書き込みも通り、埋める問い合わせで今のリポジトリになり、0031 の後に別のリポジトリが入る", async () => {
    const db = env.MIGRATION_DB;
    await applyD1Migrations(
      db,
      env.TEST_MIGRATIONS.filter((m) => m.name < "0025"),
    );
    await db.batch([
      db
        .prepare(
          `INSERT INTO runs (issue, run, job, requested_at, end_kind, owner)
         VALUES (51, 1, 'implement', ?, 'expired', 'someone')`,
        )
        .bind(T),
      db
        .prepare(
          `INSERT INTO routine_claims (id, issue, run, job, claimed, session_id, received_at)
         VALUES ('c-51', 51, 1, 'implement', 1, 's-51', ?)`,
        )
        .bind(T + 1),
      db
        .prepare(
          `INSERT INTO turn_transitions (id, issue, from_turn, to_turn, reason, run, at)
         VALUES ('t-51', 51, 'waiting', 'ai', 'gate', 1, ?)`,
        )
        .bind(T),
      db
        .prepare(
          "INSERT INTO pull_requests (pr, issue, author, opened_at) VALUES (61, 51, 'maker', ?)",
        )
        .bind(T),
      db
        .prepare(
          `INSERT INTO pr_revisions (pr, sha, seq, issue, run, first_seen_at)
         VALUES (61, 'b', 1, 51, 1, ?)`,
        )
        .bind(T),
      db
        .prepare(
          `INSERT INTO director_inbox (delivery_id, issue, event, received_at, attempts, people)
         VALUES ('d-51', 51, 'null', ?, 2, '{}')`,
        )
        .bind(T),
      db
        .prepare(
          `INSERT INTO slack_notices (id, kind, issue, result, detail, at)
         VALUES ('n-51', 'dm', 51, 'skipped', 'not-live', ?)`,
        )
        .bind(T),
      db
        .prepare(
          `INSERT INTO rejected_requests
           (minute, port, method, status, reason, key_kind, count, first_at, last_at)
         VALUES (?, 'claim', 'POST', 401, 'bad-key', 'bearer', 3, ?, ?)`,
        )
        .bind(T, T, T),
    ]);

    await applyD1Migrations(
      db,
      env.TEST_MIGRATIONS.filter((m) => m.name < "0031"),
    );
    expect(await singleIndexes(db)).toHaveLength(6);

    expect(await rows(db, "SELECT * FROM runs")).toEqual([
      {
        repository: "",
        issue: 51,
        run: 1,
        job: "implement",
        requested_at: T,
        fired_at: null,
        claimed_at: null,
        ended_at: null,
        end_kind: "expired",
        outcome: null,
        fire_failures: null,
        session_id: null,
        owner: "someone",
      },
    ]);
    expect(
      await rows(db, "SELECT repository, delivery_id, attempts, people FROM director_inbox"),
    ).toEqual([{ repository: "", delivery_id: "d-51", attempts: 2, people: "{}" }]);
    expect(await rows(db, "SELECT repository, author FROM pull_requests")).toEqual([
      { repository: "", author: "maker" },
    ]);
    expect(await rows(db, "SELECT repository, pr, run FROM review_rounds")).toEqual([
      { repository: "", pr: 61, run: 1 },
    ]);
    expect(await rows(db, "SELECT repository, issue, run, end_kind FROM run_costs")).toEqual([
      { repository: "", issue: 51, run: 1, end_kind: "expired" },
    ]);
    expect(await rows(db, "SELECT repository, issue, turn FROM turn_intervals")).toEqual([
      { repository: "", issue: 51, turn: "ai" },
    ]);
    expect(await rows(db, "SELECT repository, id FROM slack_notices")).toEqual([
      { repository: "", id: "n-51" },
    ]);
    expect(await rows(db, "SELECT repository, count FROM rejected_requests")).toEqual([
      { repository: "", count: 3 },
    ]);
    expect(await rows(db, "SELECT repository, issue, run FROM (" + rebuildRuns + ")")).toEqual([
      { repository: "", issue: 51, run: 1 },
    ]);

    // 移る間（0025 の後・前の Worker が残る間）: 前の版の Worker の、前の鍵の ON CONFLICT の書き込みが通る
    //（受け箱・回・PR・PR の版・Slack の知らせ・断ったリクエスト。前の版の src/ と同じ文）
    const old = [
      db
        .prepare(
          `INSERT INTO director_inbox (delivery_id, issue, event, change, people, pull, received_at)
         VALUES ('d-51', 51, 'null', NULL, NULL, NULL, ?)
         ON CONFLICT (delivery_id) DO NOTHING
         RETURNING delivery_id`,
        )
        .bind(T),
      db
        .prepare(
          `INSERT INTO director_inbox (delivery_id, issue, event, change, people, pull, received_at)
         VALUES ('d-52', 52, 'null', NULL, NULL, NULL, ?)
         ON CONFLICT (delivery_id) DO NOTHING
         RETURNING delivery_id`,
        )
        .bind(T),
      db
        .prepare(
          `INSERT INTO runs (issue, run, job, claimed_at) VALUES (51, 1, 'fix', ?)
         ON CONFLICT (issue, run) DO UPDATE SET
           job = COALESCE(runs.job, excluded.job),
           claimed_at = COALESCE(runs.claimed_at, excluded.claimed_at)`,
        )
        .bind(T + 1),
      db
        .prepare(
          `INSERT INTO pull_requests (pr, issue, author, updated_at) VALUES (61, 51, 'maker', ?)
         ON CONFLICT (pr) DO UPDATE SET updated_at = excluded.updated_at`,
        )
        .bind(T + 2),
      db
        .prepare(
          `INSERT INTO pr_revisions (pr, sha, seq, issue, run, additions, first_seen_at)
         VALUES (61, 'b', 1, 51, 1, 7, ?)
         ON CONFLICT (pr, sha) DO UPDATE SET additions = COALESCE(excluded.additions, pr_revisions.additions)`,
        )
        .bind(T),
      db
        .prepare(
          `INSERT INTO slack_notices (id, kind, issue, reason, result, detail, at)
         VALUES ('n-51', 'dm', 51, 'help', 'skipped', 'not-live', ?)
         ON CONFLICT (id) DO NOTHING`,
        )
        .bind(T),
      db
        .prepare(
          `INSERT INTO rejected_requests
           (minute, port, method, status, reason, key_kind, count, first_at, last_at)
         VALUES (?, 'claim', 'POST', 401, 'bad-key', 'bearer', 1, ?, ?)
         ON CONFLICT (minute, port, method, status, reason, key_kind) DO UPDATE SET
           count = count + 1, first_at = MIN(first_at, excluded.first_at), last_at = MAX(last_at, excluded.last_at)`,
        )
        .bind(T, T, T),
    ];
    const written = await db.batch(old);
    expect(written[0].results, "同じ配送の ID は入れない").toEqual([]);
    expect(written[1].results).toEqual([{ delivery_id: "d-52" }]);
    expect(await rows(db, "SELECT job, claimed_at FROM runs")).toEqual([
      { job: "implement", claimed_at: T + 1 },
    ]);
    expect(await rows(db, "SELECT updated_at FROM pull_requests")).toEqual([{ updated_at: T + 2 }]);
    expect(await rows(db, "SELECT additions FROM pr_revisions")).toEqual([{ additions: 7 }]);
    expect(await rows(db, "SELECT COUNT(*) AS n FROM slack_notices")).toEqual([{ n: 1 }]);
    expect(await rows(db, "SELECT count FROM rejected_requests")).toEqual([{ count: 4 }]);

    // 埋める: '' の行だけを今のリポジトリにする。2 度流しても同じ
    const fill = statements(backfill.replaceAll("__REPOSITORY__", A)).map((s) => db.prepare(s));
    await db.batch(fill);
    await db.batch(fill);
    // 新しい版の Worker も、移る間の D1 に書ける（自分のリポジトリの行を書き直す）
    await runStatement(db, A, { issue: 51, run: 1, endedAt: T + 3, endKind: "expired" }).run();
    for (const table of [
      "runs",
      "routine_claims",
      "turn_transitions",
      "pull_requests",
      "pr_revisions",
      "director_inbox",
      "slack_notices",
      "rejected_requests",
    ]) {
      expect(await rows(db, `SELECT DISTINCT repository FROM ${table}`), table).toEqual([
        { repository: A },
      ]);
    }
    // 0031 の前は、移る間の一意の索引が、別のリポジトリの同じ番号を断る。0031 を当てた後は入る
    await expect(
      runStatement(db, B, { issue: 51, run: 1, job: "fix", requestedAt: T + 5 }).run(),
    ).rejects.toThrow(/UNIQUE/u);
    await applyD1Migrations(db, env.TEST_MIGRATIONS);
    expect(await singleIndexes(db)).toEqual([]);
    await runStatement(db, B, { issue: 51, run: 1, job: "fix", requestedAt: T + 5 }).run();
    expect(await rows(db, "SELECT repository, job FROM runs ORDER BY repository")).toEqual([
      { repository: A, job: "implement" },
      { repository: B, job: "fix" },
    ]);
  });
});
