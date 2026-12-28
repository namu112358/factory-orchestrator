import { keepOtelEvent } from "../d1/core/d1-writes.ts";
import { type RunColumn, withRunColumn } from "../d1/run-column.ts";
import type { IssueTurnEvent } from "../github/core/github.ts";
import { handOver } from "../ingest/forward.ts";
import { checkKey } from "../ingest/ingest.ts";
import { rejectJson } from "../ingest/rejection.ts";
import { findWatched, scopedRoute } from "../repository/core/registry.ts";
import { watchedRepositoriesOf } from "../repository/registry.ts";
import { repositoryOf } from "../repository/repository.ts";
import { directorOf, scopeOfSession } from "../repository/scope.ts";
import { type AxiomEnv, type SessionLookup, sendAxiom } from "./axiom.ts";
import type { SessionRun } from "./core/axiom.ts";
import {
  fingerprint,
  heartbeatDeliveryId,
  heartbeatsFrom,
  sessionsToResolve,
  type OtelEvent,
  type OtelMetricPoint,
  type OtelSpan,
  parseLogs,
  parseMetrics,
  parseTraces,
  TOO_MANY,
} from "./core/otlp.ts";

/** OTLP_KEY は任意の秘密の値なので、生成した Env の型には無い（無ければすべて断る） */
export type OtlpEnv = AxiomEnv & { OTLP_KEY?: string };

/** 答えを返した後に回す口（Worker の ctx）。無ければ（テスト）、待ってから答える */
type Later = { waitUntil(promise: Promise<unknown>): void };

async function afterAnswer(later: Later | undefined, work: Promise<void>): Promise<void> {
  if (later) later.waitUntil(work);
  else await work;
}

/** バイト */
export const MAX_OTLP_BODY = 1024 * 1024;
/** 1 つの batch に入れる文の数（D1 に一度に流しすぎないため。重複は主キーで捨てるので、分けても結果は同じ） */
const BATCH_SIZE = 50;

const json = (body: unknown, status = 200) => Response.json(body, { status });

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return new Uint8Array(digest).toHex();
}

type Sessioned = {
  sessionId: string | null;
  ccrSessionId?: string | null;
  origin: string | null;
};

/** env: オーケストレーターを引く環境変数・rowEnv: 残す行と Axiom のリポジトリを決める環境変数 */
type RecordScope = { env: OtlpEnv; rowEnv: OtlpEnv };

/**
 * 頭（`/r/<owner>/<name>`）の無い受け口に届いた記録を、そのセッションが回を取ったリポジトリのものにする（Routine の環境の
 * 送り先を、Worker ごとに 1 つで済ませる）。1 回の送信は 1 つのセッションのものなので、まとめて 1 つのリポジトリに決める。
 * 回を取っていなければ（`/claim` の前・自動で起動したものでないセッション）、行だけを作業フォルダのリポジトリのものにする。
 * 名乗りだけで生存の印の届く先まで変えないため
 */
async function recordScope(
  request: Request,
  env: OtlpEnv,
  records: readonly Sessioned[],
): Promise<RecordScope> {
  if (scopedRoute(new URL(request.url).pathname).repository !== null) return { env, rowEnv: env };
  const ids = records
    .flatMap((r) => [r.sessionId, r.ccrSessionId ?? null])
    .filter((id): id is string => id !== null);
  const claimed = await scopeOfSession(env, [...new Set(ids)]);
  if (claimed !== null) return { env: claimed, rowEnv: claimed };
  const origin = records.find((r) => r.origin !== null)?.origin ?? null;
  return { env, rowEnv: origin === null ? env : await originEnv(env, origin) };
}

/** 台帳に無いリポジトリは、非公開かもしれない名前を残さず、環境変数のリポジトリの費用にも混ぜない（リポジトリの無い行にする） */
async function originEnv(env: OtlpEnv, origin: string): Promise<OtlpEnv> {
  const { repositories, unavailable } = await watchedRepositoriesOf(env);
  const watched = findWatched(repositories, origin);
  if (watched === undefined && unavailable) return env;
  return { ...env, GITHUB_REPOSITORY: watched?.repository ?? "" } as OtlpEnv;
}

function unsupportedFormat(request: Request): "bad-type" | "bad-encoding" | null {
  const type = (request.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (type !== "application/json") return "bad-type";
  const encoding = (request.headers.get("content-encoding") ?? "identity").trim().toLowerCase();
  return encoding === "identity" ? null : "bad-encoding";
}

/** 上限を超えたら null。申告の長さで断れるものは、本文を読まずに断る */
async function readWithinLimit(request: Request): Promise<ArrayBuffer | null> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > MAX_OTLP_BODY) return null;
  const raw = await request.arrayBuffer();
  return raw.byteLength > MAX_OTLP_BODY ? null : raw;
}

async function readOtlp(
  request: Request,
  env: OtlpEnv,
): Promise<{ input: unknown } | { response: Response }> {
  const auth = request.headers.get("authorization");
  const given = auth?.startsWith("Bearer ") ? auth.slice("Bearer ".length) : null;
  const keyFailure = await checkKey(env.OTLP_KEY, given);
  if (keyFailure) return { response: rejectJson("認められません", 401, keyFailure) };
  const formatFailure = unsupportedFormat(request);
  if (formatFailure) {
    const error = "JSON（application/json、圧縮なし）だけを受けます";
    return { response: rejectJson(error, 415, formatFailure) };
  }
  const raw = await readWithinLimit(request);
  if (raw === null) return { response: rejectJson("本文が大きすぎます", 413, "too-large") };
  try {
    return { input: JSON.parse(new TextDecoder().decode(raw)) };
  } catch {
    return { response: rejectJson("本文が JSON ではありません", 400, "bad-body") };
  }
}

async function runInBatches(env: Env, statements: D1PreparedStatement[]): Promise<void> {
  for (let i = 0; i < statements.length; i += BATCH_SIZE) {
    await env.DB.batch(statements.slice(i, i + BATCH_SIZE));
  }
}

/**
 * 書けなければ落とす（OTLP の記録は分析のためだけなので、後で書き直さない）。落とした（書けなかったかもしれない）記録の数を返す
 */
async function writeOrDrop(
  what: string,
  count: number,
  write: (column: RunColumn) => Promise<void>,
): Promise<number> {
  try {
    await withRunColumn(write);
    return 0;
  } catch (error) {
    console.error(`D1 に書けないので、OTLP の${what}を落としました`, { dropped: count }, error);
    return count;
  }
}

/** 落とした記録があれば、OTLP の答えの partialSuccess に入れる（送り手は送り直さない） */
function partial(field: string, dropped: number): Record<string, unknown> {
  if (dropped === 0) return {};
  return {
    partialSuccess: { [field]: dropped, errorMessage: "D1 に書けないので、記録を落としました" },
  };
}

/**
 * セッションの行（D1 の sessions）を、そのセッションの otel_events から書き直す文。決め方は queries/rebuild-sessions.sql と同じ
 * （それをセッション 1 つに絞ったもの）。同じ batch で記録を入れた後に流す。
 */
function sessionStatement(env: Env, sessionId: string): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO sessions (session_id, issue, run, ccr_session_id, model, first_at, last_at, repository)
     SELECT
       e.session_id,
       (SELECT x.issue FROM otel_events AS x
        WHERE x.session_id = e.session_id AND x.issue IS NOT NULL
        ORDER BY x.at DESC, x.id DESC LIMIT 1),
       (SELECT x.run FROM otel_events AS x
        WHERE x.session_id = e.session_id AND x.issue IS NOT NULL
        ORDER BY x.at DESC, x.id DESC LIMIT 1),
       (SELECT x.ccr_session_id FROM otel_events AS x
        WHERE x.session_id = e.session_id AND x.ccr_session_id IS NOT NULL
        ORDER BY x.at DESC, x.id DESC LIMIT 1),
       (SELECT x.model FROM otel_events AS x
        WHERE x.session_id = e.session_id AND x.name = 'claude_code.api_request' AND x.model IS NOT NULL
        GROUP BY x.model ORDER BY COUNT(*) DESC, x.model LIMIT 1),
       MIN(e.at),
       MAX(e.at),
       ?
     FROM otel_events AS e
     WHERE e.session_id = ?
     GROUP BY e.session_id
     ON CONFLICT (session_id) DO UPDATE SET
       issue = excluded.issue, run = excluded.run, ccr_session_id = excluded.ccr_session_id,
       model = excluded.model, first_at = excluded.first_at, last_at = excluded.last_at,
       repository = excluded.repository`,
  ).bind(repositoryOf(env), sessionId);
}

const jsonText = (v: unknown) => JSON.stringify(v);
const bit = (v: boolean | null) => (v === null ? null : Number(v));

async function eventStatement(
  env: Env,
  e: OtelEvent,
  receivedAt: number,
  column: RunColumn,
): Promise<D1PreparedStatement> {
  const id = e.key ?? `h:${await sha256Hex(fingerprint(e))}`;
  return env.DB.prepare(
    `INSERT INTO otel_events
       (id, name, at, session_id, ccr_session_id, prompt_id, sequence, issue, ${column},
        tool_name, success, duration_ms, error_type, decision, decision_source, permission_mode,
        status_code, model, cost_usd, input_tokens, output_tokens, cache_read_tokens,
        cache_creation_tokens, attributes, attribute_keys, resource, resource_keys, received_at,
        repository)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO NOTHING`,
  ).bind(
    id,
    e.name,
    e.at,
    e.sessionId,
    e.ccrSessionId,
    e.promptId,
    e.sequence,
    e.issue,
    e.round,
    e.toolName,
    bit(e.success),
    e.durationMs,
    e.errorType,
    e.decision,
    e.decisionSource,
    e.permissionMode,
    e.statusCode,
    e.model,
    e.costUsd,
    e.inputTokens,
    e.outputTokens,
    e.cacheReadTokens,
    e.cacheCreationTokens,
    jsonText(e.attributes),
    jsonText(e.attributeKeys),
    jsonText(e.resource),
    jsonText(e.resourceKeys),
    receivedAt,
    repositoryOf(env),
  );
}

async function metricStatement(
  env: Env,
  p: OtelMetricPoint,
  receivedAt: number,
  column: RunColumn,
): Promise<D1PreparedStatement> {
  return env.DB.prepare(
    `INSERT INTO otel_metrics
       (id, name, unit, kind, temporality, value, count, start_at, at, session_id, issue, ${column},
        attributes, attribute_keys, resource, received_at, repository)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO NOTHING`,
  ).bind(
    await sha256Hex(fingerprint(p)),
    p.name,
    p.unit,
    p.kind,
    p.temporality,
    p.value,
    p.count,
    p.startAt,
    p.at,
    p.sessionId,
    p.issue,
    p.round,
    jsonText(p.attributes),
    jsonText(p.attributeKeys),
    jsonText(p.resource),
    receivedAt,
    repositoryOf(env),
  );
}

/**
 * POST /otlp/v1/logs。断っていない許可の判定（claude_code.tool_decision）は残さない（D1 の 1 日の書き込みの上限のため）。
 * resource の factory.round は、回の列 run に入れる。
 * 生存にする記録で Issue と回の分かるものは、オーケストレーターへ heartbeat として渡す（1 分に 1 回まで）。Issue と回の属性が無い記録
 * （Routine では起動ごとに付けられない）は、セッションの ID でオーケストレーターに「今その回を取っているセッションか」を聞き、取っていれば、
 * その回の heartbeat にする。heartbeat はオーケストレーターへ直に渡す（重複は、オーケストレーターが 1 分ごとの配送の ID で捨てる）。オーケストレーターに届かなければ
 * 受け箱に入れ（毎時の Cron が渡し直す）、503 を返す（OTLP の送り手が送り直す。記録は重複として捨てる）。
 * D1 に書けなければ記録を落とし、heartbeat だけを渡す。
 */
export async function handleOtlpLogs(
  request: Request,
  base: OtlpEnv,
  later?: Later,
): Promise<Response> {
  const read = await readOtlp(request, base);
  if ("response" in read) return read.response;
  const receivedAt = Date.now();
  const events = parseLogs(read.input, receivedAt);
  if (events === null) return rejectJson("OTLP の logs の形が合いません", 400, "bad-shape");
  if (events === TOO_MANY) return rejectJson("記録が多すぎます", 413, "too-many");
  const { env, rowEnv } = await recordScope(request, base, events);

  const lookup = sessionLookup(env);
  const heartbeats = await heartbeatsToSend(lookup, events, receivedAt);
  const kept = events.filter(keepOtelEvent);
  const sessionIds = [...new Set(kept.flatMap((e) => (e.sessionId === null ? [] : [e.sessionId])))];
  const dropped = await writeOrDrop("記録", kept.length, async (column) => {
    const statements = await Promise.all(
      kept.map((e) => eventStatement(rowEnv, e, receivedAt, column)),
    );
    // セッションの行は、記録を入れた後に otel_events から書き直す（マイグレーション 0019 の前の D1 には表が無い）
    if (column === "run") statements.push(...sessionIds.map((id) => sessionStatement(rowEnv, id)));
    await runInBatches(env, statements);
  });
  // Axiom へは答えを返した後に送る（送れなくても、答え・生存の印は変えない）
  await afterAnswer(later, sendAxiom(rowEnv, "logs", read.input, { lookup }));

  let forwarded = true;
  for (const h of heartbeats) {
    const handed = await handOver(env, h.deliveryId, h.turn, receivedAt);
    if (handed !== "delivered" && handed !== "duplicate") forwarded = false;
  }
  if (!forwarded) return json({ error: "オーケストレーターへ渡せませんでした" }, 503);
  // ExportLogsServiceResponse（全部受けたら partialSuccess は無し）
  return json(partial("rejectedLogRecords", dropped));
}

/**
 * セッションの ID から、オーケストレーターが知っている回を引く口（1 回の受け取りの間だけ答えを覚える）。オーケストレーターに聞けなかったときは undefined を
 * 返し、覚えない（次に聞いたとき、また聞く）
 */
function sessionLookup(env: Env): SessionLookup {
  const known = new Map<string, SessionRun | null>();
  const director = directorOf(env);
  return async (id) => {
    if (known.has(id)) return known.get(id);
    try {
      const found = await director.sessionRun(id);
      known.set(id, found);
      return found;
    } catch (error) {
      console.error("セッションの回をオーケストレーターに聞けませんでした", error);
      return undefined;
    }
  };
}

type Heartbeat = { deliveryId: string; turn: IssueTurnEvent };

/** 重なりは、足していく途中の一覧と比べて除く（別々のセッションの ID が、同じ回に結ばれることもある） */
async function heartbeatsToSend(
  lookup: SessionLookup,
  events: readonly OtelEvent[],
  receivedAt: number,
): Promise<Heartbeat[]> {
  const heartbeats: Heartbeat[] = heartbeatsFrom(events, receivedAt);
  for (const h of await sessionHeartbeats(lookup, events, receivedAt)) {
    if (!heartbeats.some((x) => x.deliveryId === h.deliveryId)) heartbeats.push(h);
  }
  return heartbeats;
}

/** オーケストレーターに聞けなかった記録は、heartbeat にしない（記録は残す。次の記録で、また聞く） */
async function sessionHeartbeats(
  lookup: SessionLookup,
  events: readonly OtelEvent[],
  receivedAt: number,
): Promise<Heartbeat[]> {
  const out: Heartbeat[] = [];
  for (const ids of sessionsToResolve(events)) {
    for (const id of ids) {
      const found = await lookup(id);
      if (found === undefined) break;
      if (!found) continue;
      out.push({
        deliveryId: heartbeatDeliveryId(found.issue, found.run, receivedAt),
        turn: {
          issue: found.issue,
          event: { type: "heartbeat", run: found.run, at: receivedAt },
        },
      });
      break;
    }
  }
  return out;
}

export async function handleOtlpMetrics(
  request: Request,
  base: OtlpEnv,
  later?: Later,
): Promise<Response> {
  const read = await readOtlp(request, base);
  if ("response" in read) return read.response;
  const receivedAt = Date.now();
  const points = parseMetrics(read.input, receivedAt);
  if (points === null) return rejectJson("OTLP の metrics の形が合いません", 400, "bad-shape");
  if (points === TOO_MANY) return rejectJson("点が多すぎます", 413, "too-many");
  const { env, rowEnv } = await recordScope(request, base, points);
  const dropped = await writeOrDrop("メトリクスの点", points.length, async (column) =>
    runInBatches(
      env,
      await Promise.all(points.map((p) => metricStatement(rowEnv, p, receivedAt, column))),
    ),
  );
  await afterAnswer(
    later,
    sendAxiom(rowEnv, "metrics", read.input, { lookup: sessionLookup(env) }),
  );
  return json(partial("rejectedDataPoints", dropped));
}

async function spanStatement(
  env: Env,
  s: OtelSpan,
  receivedAt: number,
  column: RunColumn,
): Promise<D1PreparedStatement> {
  const id = s.key ?? `h:${await sha256Hex(fingerprint(s))}`;
  return env.DB.prepare(
    `INSERT INTO otel_spans
       (id, trace_id, span_id, parent_span_id, name, start_at, end_at, duration_ms, status,
        session_id, ccr_session_id, issue, ${column}, tool_name, model, input_tokens, output_tokens,
        cache_read_tokens, cache_creation_tokens, success, event_names, attributes, attribute_keys,
        resource, resource_keys, received_at, repository)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO NOTHING`,
  ).bind(
    id,
    s.traceId,
    s.spanId,
    s.parentSpanId,
    s.name,
    s.at,
    s.endAt,
    s.durationMs,
    s.status,
    s.sessionId,
    s.ccrSessionId,
    s.issue,
    s.round,
    s.toolName,
    s.model,
    s.inputTokens,
    s.outputTokens,
    s.cacheReadTokens,
    s.cacheCreationTokens,
    bit(s.success),
    jsonText(s.eventNames),
    jsonText(s.attributes),
    jsonText(s.attributeKeys),
    jsonText(s.resource),
    jsonText(s.resourceKeys),
    receivedAt,
    repositoryOf(env),
  );
}

/** スパンからオーケストレーターへは何も渡さない（生存は logs から渡す） */
export async function handleOtlpTraces(
  request: Request,
  base: OtlpEnv,
  later?: Later,
): Promise<Response> {
  const read = await readOtlp(request, base);
  if ("response" in read) return read.response;
  const receivedAt = Date.now();
  const spans = parseTraces(read.input, receivedAt);
  if (spans === null) return rejectJson("OTLP の traces の形が合いません", 400, "bad-shape");
  if (spans === TOO_MANY) return rejectJson("スパンが多すぎます", 413, "too-many");
  const { env, rowEnv } = await recordScope(request, base, spans);
  const dropped = await writeOrDrop("スパン", spans.length, async (column) =>
    runInBatches(
      env,
      await Promise.all(spans.map((s) => spanStatement(rowEnv, s, receivedAt, column))),
    ),
  );
  await afterAnswer(later, sendAxiom(rowEnv, "traces", read.input, { lookup: sessionLookup(env) }));
  // ExportTraceServiceResponse（全部受けたら partialSuccess は無し）
  return json(partial("rejectedSpans", dropped));
}
