/**
 * Slack の Interactivity の受け口（docs/runbooks/slack.md）。「相談の文を出す」の押しを受ける。使わなくなった「答えた・続ける」
 * 「答える」の押しと入力欄の送りには、D1・キュー・GitHub に触れず、押した人にだけ見える断りの文を返す
 */
import {
  ephemeral,
  type RetiredPress,
  retiredPress,
  RETIRED_TEXT,
  retiredView,
  retiredMessage,
  verifySlackSignature,
} from "./core/slack-action.ts";
import { handleConsultPayload } from "./slack-consult.ts";
import {
  defaultDeps,
  EDGE_TIMEOUT_MS,
  type SlackActionDeps,
  type SlackActionEnv,
  tellPresser,
} from "./slack-edge.ts";

/**
 * 断る応答を作る。理由の印を付けて数えるのは ingest（src/ingest/rejection.ts）で、slack は ingest を読めない（モジュールの向き）ので、
 * src/index.ts が渡す
 */
export type SlackReject = (
  error: string,
  status: number,
  reason: "not-configured" | "no-signature" | "too-large" | "bad-signature",
) => Response;

/** Slack の block_actions の payload は、元のメッセージのブロックを含むので数十 KB になりうる */
const MAX_BODY_BYTES = 256 * 1024;

const encoder = new TextEncoder();

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(message));
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function refuseRetired(press: RetiredPress, d: SlackActionDeps): Promise<Response> {
  if (press.kind === "view") return Response.json(retiredView());
  await tellPresser(d, press.responseUrl, RETIRED_TEXT, EDGE_TIMEOUT_MS);
  return Response.json(ephemeral(RETIRED_TEXT));
}

/**
 * `POST /slack`。署名が合わない・時刻が離れている・秘密の値が無い要求は 401。知っている押しでなければ 200 で何もしない
 */
export async function handleSlackRequest(
  request: Request,
  env: SlackActionEnv,
  deps: Partial<SlackActionDeps> & { reject: SlackReject },
): Promise<Response> {
  const d = { ...defaultDeps(), ...deps };
  if (!env.SLACK_SIGNING_SECRET) return deps.reject("受けていません", 401, "not-configured");
  const timestamp = request.headers.get("x-slack-request-timestamp");
  const signature = request.headers.get("x-slack-signature");
  if (timestamp === null || signature === null) {
    return deps.reject("署名がありません", 401, "no-signature");
  }
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) {
    return deps.reject("本文が大きすぎます", 413, "too-large");
  }
  const body = await request.text();
  const verified = await verifySlackSignature({
    secret: env.SLACK_SIGNING_SECRET,
    timestamp,
    signature,
    body,
    now: d.now(),
    hmac: hmacHex,
  });
  if (!verified) return deps.reject("署名が合いません", 401, "bad-signature");
  const payload = new URLSearchParams(body).get("payload");
  const retired = retiredPress(payload);
  if (retired !== null) return refuseRetired(retired, d);
  const consulted = await handleConsultPayload(payload, env, d);
  return consulted ?? new Response(null, { status: 200 });
}

/**
 * GITHUB_SYNC_QUEUE に残った、使わなくなった Slack の押しの伝言を受けたら true（GitHub に書かず、記録して ack する）。
 * src/index.ts が GitHub への写しの受け手（src/dispatch/github-sync.ts）に渡す（dispatch は slack を読めない）。
 * ほかの知らない伝言は、写しの受け手が記録して ack する
 */
export function handleSlackPress(message: Message<unknown>): boolean {
  const retired = retiredMessage(message.body);
  if (retired === null) return false;
  console.warn("使わなくなった Slack の押しの伝言を、書かずに捨てます", message.id, retired);
  message.ack();
  return true;
}
