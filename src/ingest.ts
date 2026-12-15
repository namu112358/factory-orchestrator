import { githubRecord, taskLabels, toTurnEvent } from "./core/github.ts";
import { parseSignal, signalToTurnEvent } from "./core/signal.ts";
import { forwardToDirector } from "./director.ts";

const encoder = new TextEncoder();
const SIGNATURE = /^sha256=([0-9a-f]{64})$/;

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++)
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

/** GitHub の署名（`sha256=` と HMAC-SHA256 の 16 進）を、時間の差が出ない比べ方で確かめる */
export async function verifyGithubSignature(
  secret: string | undefined,
  body: ArrayBuffer,
  header: string | null,
): Promise<boolean> {
  const match = SIGNATURE.exec(header ?? "");
  if (!secret || !match) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const expected = await crypto.subtle.sign("HMAC", key, body);
  return crypto.subtle.timingSafeEqual(expected, hexToBytes(match[1]));
}

/** 鍵を比べる。長さで差が出ないよう、両方の SHA-256 を時間の差が出ない比べ方で比べる */
export async function sameKey(
  expected: string | undefined,
  given: string | null,
): Promise<boolean> {
  if (!expected || given === null) return false;
  const [a, b] = await Promise.all(
    [expected, given].map((v) => crypto.subtle.digest("SHA-256", encoder.encode(v))),
  );
  return crypto.subtle.timingSafeEqual(a, b);
}

const json = (body: unknown, status = 200) => Response.json(body, { status });
const unauthorized = () => json({ error: "認められません" }, 401);
const badRequest = (error: string) => json({ error }, 400);

/** 本文を JSON として読む。GitHub の form 形式（payload=...）も受ける。読めなければ undefined */
function parsePayload(raw: ArrayBuffer, contentType: string | null): unknown {
  try {
    const text = new TextDecoder().decode(raw);
    if (contentType?.startsWith("application/x-www-form-urlencoded")) {
      const payload = new URLSearchParams(text).get("payload");
      return payload === null ? undefined : JSON.parse(payload);
    }
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * POST /github: 署名が合えば、出来事の残す項目だけを D1 に入れる。
 * 署名が合わなければ 401 で、何も入れない。同じ配送の ID は、2 回めは入れずに 200 を返す。
 */
export async function handleGithub(request: Request, env: Env): Promise<Response> {
  const raw = await request.arrayBuffer();
  const signature = request.headers.get("x-hub-signature-256");
  if (!(await verifyGithubSignature(env.GITHUB_WEBHOOK_SECRET, raw, signature))) {
    return unauthorized();
  }
  const delivery = request.headers.get("x-github-delivery");
  const event = request.headers.get("x-github-event");
  if (!delivery || !event) return badRequest("配送の ID か出来事の種類がありません");
  const payload = parsePayload(raw, request.headers.get("content-type"));
  if (payload === undefined) return badRequest("本文が JSON ではありません");

  const receivedAt = Date.now();
  const r = githubRecord(event, payload);
  const statements = [
    env.DB.prepare(
      `INSERT INTO github_events
         (delivery_id, event, action, issue, pr, label, check_name, check_conclusion,
          review_state, merged, sender, received_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (delivery_id) DO NOTHING`,
    ).bind(
      delivery,
      r.event,
      r.action,
      r.issue,
      r.pr,
      r.label,
      r.checkName,
      r.checkConclusion,
      r.reviewState,
      r.merged === null ? null : Number(r.merged),
      r.sender,
      receivedAt,
    ),
  ];
  const task = taskLabels(event, payload);
  if (task) {
    statements.push(
      env.DB.prepare(
        `INSERT INTO tasks (delivery_id, issue, type, risk, difficulty, received_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (delivery_id) DO NOTHING`,
      ).bind(delivery, task.issue, task.type, task.risk, task.difficulty, receivedAt),
    );
  }
  const [inserted] = await env.DB.batch(statements);
  if (inserted.meta.changes === 0) return json({ stored: false, duplicate: true });

  const turn = toTurnEvent(event, payload, receivedAt);
  if (turn) await forwardToDirector(env, turn);
  return json({ stored: true });
}

/** POST /signal: 鍵（`Authorization: Bearer <鍵>`）が合えば、知らせを D1 に入れる。合わなければ 401 */
export async function handleSignal(request: Request, env: Env): Promise<Response> {
  const auth = request.headers.get("authorization");
  const given = auth?.startsWith("Bearer ") ? auth.slice("Bearer ".length) : null;
  if (!(await sameKey(env.SIGNAL_KEY, given))) return unauthorized();

  let input: unknown;
  try {
    input = await request.json();
  } catch {
    return badRequest("本文が JSON ではありません");
  }
  const signal = parseSignal(input);
  if (!signal) return badRequest("知らせの形が合いません");

  const receivedAt = Date.now();
  await env.DB.prepare(
    `INSERT INTO session_signals (kind, session_id, hook, tool, issue, round, at, received_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      signal.kind,
      signal.sessionId,
      signal.hook,
      signal.tool,
      signal.issue,
      signal.round,
      signal.at,
      receivedAt,
    )
    .run();

  const turn = signalToTurnEvent(signal, receivedAt);
  if (turn) await forwardToDirector(env, turn);
  return json({ stored: true });
}
