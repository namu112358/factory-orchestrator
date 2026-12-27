/**
 * 頭（`/r/<owner>/<name>`）の無い OTLP の受け口が、記録を、セッションが回を取ったリポジトリに結ぶ（src/repository/scope.ts の
 * scopeOfSession）。回の取りは、オーケストレーターの表に直に書く（台帳のリポジトリのオーケストレーターを、起動から流す台が無いため）
 */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Director } from "../../src/director/director.ts";
import { scopeFor } from "../../src/repository/scope.ts";
import { handleOtlpLogs, handleOtlpTraces, type OtlpEnv } from "../../src/telemetry/otlp.ts";

const BASE = "https://worker.example";
const T = Date.UTC(2026, 11, 22, 1, 0, 0);

const fresh = () => `otlp-scope-${crypto.randomUUID()}`;

const insert = (repository: string, mode: string) =>
  env.DB.prepare(
    "INSERT INTO repositories (repository, mode, settings, updated_at) VALUES (?, ?, '{}', 0)",
  )
    .bind(repository, mode)
    .run();

/** そのリポジトリのオーケストレーターで、セッションが回を取ったことにする（outcome があれば、終わりを受けた後） */
const claimed = (director: string, session: string, issue: number, outcome: string | null = null) =>
  runInDurableObject(env.DIRECTOR.getByName(director), (_: Director, state) => {
    state.storage.sql.exec(
      `INSERT INTO claims (issue, run, job, token_hash, claimed_at, session_id, outcome)
       VALUES (?, 1, 'implement', 'hash', ?, ?, ?)`,
      issue,
      T,
      session,
      outcome,
    );
  });

const received = (director: string, delivery: string): Promise<number> =>
  runInDurableObject(
    env.DIRECTOR.getByName(director),
    (_: Director, state) =>
      state.storage.sql
        .exec<{ n: number }>("SELECT COUNT(*) AS n FROM deliveries WHERE delivery_id = ?", delivery)
        .one().n,
  );

const str = (key: string, value: string) => ({ key, value: { stringValue: value } });
const int = (key: string, value: number) => ({ key, value: { intValue: String(value) } });

const OTLP_KEY = "test-otlp-key";
// テストの env に OTLP_KEY は無いので、受け手を直に呼ぶ
const otlpEnv: OtlpEnv = { ...env, OTLP_KEY };

const post = (path: string, body: unknown, e: OtlpEnv = otlpEnv) =>
  (path.endsWith("/traces") ? handleOtlpTraces : handleOtlpLogs)(
    new Request(`${BASE}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${OTLP_KEY}` },
      body: JSON.stringify(body),
    }),
    e,
  );

/** 生存にする記録（tool_result）を 1 つ。issue があれば、resource に Issue と回を付ける */
const logs = (session: string, issue?: number) => ({
  resourceLogs: [
    {
      resource: {
        attributes: [
          str("service.name", "claude-code"),
          ...(issue === undefined ? [] : [int("factory.issue", issue), int("factory.round", 1)]),
        ],
      },
      scopeLogs: [
        {
          scope: { name: "com.anthropic.claude_code.events" },
          logRecords: [
            {
              timeUnixNano: `${T}000000`,
              body: { stringValue: "claude_code.tool_result" },
              attributes: [
                str("event.name", "tool_result"),
                str("session.id", session),
                str("prompt.id", "prompt-1"),
                int("event.sequence", 1),
                str("tool_name", "Bash"),
                str("success", "true"),
              ],
            },
          ],
        },
      ],
    },
  ],
});

const spans = (session: string) => ({
  resourceSpans: [
    {
      resource: { attributes: [str("service.name", "claude-code")] },
      scopeSpans: [
        {
          spans: [
            {
              traceId: crypto.randomUUID().replaceAll("-", ""),
              spanId: crypto.randomUUID().replaceAll("-", "").slice(0, 16),
              name: "claude_code.tool",
              startTimeUnixNano: `${T}000000`,
              endTimeUnixNano: `${T + 5}000000`,
              attributes: [str("session.id", session)],
            },
          ],
        },
      ],
    },
  ],
});

const repositoryOf = async (table: "otel_events" | "otel_spans", session: string) =>
  (
    await env.DB.prepare(`SELECT repository FROM ${table} WHERE session_id = ?`)
      .bind(session)
      .first<{ repository: string }>()
  )?.repository;

const heartbeatId = (issue: number, at: number) => `otlp:${issue}:1:${Math.floor(at / 60_000)}`;

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await env.DB.exec("DELETE FROM repositories");
});

describe("頭の無い OTLP の受け口", () => {
  it("台帳の 2 つのリポジトリで回を取ったセッションの記録は、それぞれのリポジトリの行になり、生存の印がそれぞれのオーケストレーターに届く", async () => {
    const [a, b] = [`owner/${fresh()}`, `owner/${fresh()}`];
    await insert(a, "live");
    await insert(b, "shadow");
    const [sessionA, sessionB] = [fresh(), fresh()];
    await claimed(a, sessionA, 11);
    await claimed(b, sessionB, 11);
    const now = Date.now();

    expect((await post("/otlp/v1/logs", logs(sessionA, 11))).status).toBe(200);
    expect((await post("/otlp/v1/logs", logs(sessionB, 11))).status).toBe(200);
    expect((await post("/otlp/v1/traces", spans(sessionB))).status).toBe(200);

    expect(await repositoryOf("otel_events", sessionA)).toBe(a);
    expect(await repositoryOf("otel_events", sessionB)).toBe(b);
    expect(await repositoryOf("otel_spans", sessionB)).toBe(b);
    const ids = [heartbeatId(11, now), heartbeatId(11, Date.now())];
    for (const [director, other] of [
      [a, b],
      [b, a],
    ] as const) {
      const got = await Promise.all(ids.map((id) => received(director, id)));
      expect(Math.max(...got), director).toBe(1);
      expect(Math.max(...(await Promise.all(ids.map((id) => received("main", id))))), other).toBe(
        0,
      );
    }
  });

  it("終わりを受けた後に届いた記録も、同じリポジトリの行になる（止めたリポジトリでも）", async () => {
    const repository = `owner/${fresh()}`;
    await insert(repository, "paused");
    const session = fresh();
    await claimed(repository, session, 12, "pr-created");
    expect((await post("/otlp/v1/logs", logs(session))).status).toBe(200);
    expect(await repositoryOf("otel_events", session)).toBe(repository);
  });

  it("どのリポジトリでも回を取っていないセッションの記録は、今までどおり環境変数のリポジトリの行になる", async () => {
    await insert(`owner/${fresh()}`, "shadow");
    const session = fresh();
    expect((await post("/otlp/v1/logs", logs(session))).status).toBe(200);
    expect(await repositoryOf("otel_events", session)).toBe(env.GITHUB_REPOSITORY);
  });

  it("環境変数のリポジトリを置かない Worker でも、回を取ったリポジトリの行になる（引けなければ、リポジトリの無い行）", async () => {
    const bare: OtlpEnv = { ...otlpEnv, GITHUB_REPOSITORY: "" };
    const repository = `owner/${fresh()}`;
    await insert(repository, "live");
    const [claimedSession, stranger] = [fresh(), fresh()];
    await claimed(repository, claimedSession, 14);
    expect((await post("/otlp/v1/logs", logs(claimedSession), bare)).status).toBe(200);
    expect((await post("/otlp/v1/logs", logs(stranger), bare)).status).toBe(200);
    expect(await repositoryOf("otel_events", claimedSession)).toBe(repository);
    expect(await repositoryOf("otel_events", stranger)).toBe("");
  });

  it("頭の付いた受け口は、ほかのリポジトリで回を取ったセッションの記録でも、頭のリポジトリの行にする", async () => {
    const [a, b] = [`owner/${fresh()}`, `owner/${fresh()}`];
    await insert(a, "shadow");
    await insert(b, "shadow");
    const session = fresh();
    await claimed(a, session, 13);
    // Worker の入り口（src/index.ts）と同じに、頭のリポジトリの環境変数で受け手を呼ぶ
    const scoped = await scopeFor(otlpEnv, b);
    expect((await post(`/r/${b}/otlp/v1/logs`, logs(session), scoped!)).status).toBe(200);
    expect(await repositoryOf("otel_events", session)).toBe(b);
  });
});
