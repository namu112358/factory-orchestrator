import { parseClaimInput, parseDoneInput } from "./core/run.ts";
import { DIRECTOR_NAME } from "./director.ts";
import { credential, sameKey } from "./ingest.ts";

const json = (body: unknown, status = 200) => Response.json(body, { status });

/** 合言葉を受けるヘッダ（`/claim` の鍵・`/done` の合言葉） */
export const CLAIM_KEY_HEADER = "x-factory-claim-key";
export const DONE_TOKEN_HEADER = "x-factory-done-token";

async function readJson(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    return undefined;
  }
}

/**
 * POST /claim: Routine が回を取る。鍵（ROUTINE_CLAIM_KEY）は `X-Factory-Claim-Key` で受ける（無ければ `Authorization: Bearer`）。
 * 時間の差が出ない比べ方で確かめる。
 * 本文は `{ "issue": 7, "run": 2, "session_id": "<任意。セッションの ID>" }`。session_id は routine_claims に残し、
 * OpenTelemetry の記録（otel_events.session_id）を Issue と回に結ぶのに使う。
 * 取れたのが先の 1 つなら、仕事の中身と、その回だけに効く合言葉を返す。
 * 取れなければ「何もせずに終える」を返す（どちらも 200）。
 */
export async function handleClaim(request: Request, env: Env): Promise<Response> {
  if (!(await sameKey(env.ROUTINE_CLAIM_KEY, credential(request, CLAIM_KEY_HEADER)))) {
    return json({ error: "認められません" }, 401);
  }
  const input = parseClaimInput(await readJson(request));
  if (!input) return json({ error: "本文の形が合いません" }, 400);
  const result = await env.DIRECTOR.getByName(DIRECTOR_NAME).claim(input);
  if (!result.claimed) return json({ claimed: false, action: "exit" });
  return json({
    claimed: true,
    action: "work",
    issue: input.issue,
    run: input.run,
    job: result.job,
    token: result.token,
    done_url: new URL("/done", request.url).href,
  });
}

/**
 * POST /done: Routine が終わり方を知らせる。合言葉（`/claim` が返した token）は `X-Factory-Done-Token` で受ける
 * （無ければ `Authorization: Bearer`）。
 * 本文は `{ "issue": 7, "run": 2, "outcome": "pr-created" | "blocked" | "failed" }`。
 * 合言葉が合わなければ 401、回が古い・前に違う終わり方を受けたときは 409。同じ `/done` を 2 回受けても、答えは同じ。
 */
export async function handleDone(request: Request, env: Env): Promise<Response> {
  const token = credential(request, DONE_TOKEN_HEADER);
  if (!token) return json({ error: "認められません" }, 401);
  const input = parseDoneInput(await readJson(request));
  if (!input) return json({ error: "本文の形が合いません" }, 400);
  const result = await env.DIRECTOR.getByName(DIRECTOR_NAME).finish({ ...input, token });
  if (result.ok)
    return json({ done: true, issue: input.issue, run: input.run, outcome: result.outcome });
  if (result.reason === "unauthorized") return json({ error: "認められません" }, 401);
  if (result.reason === "stale") return json({ error: "回が古いので受けません" }, 409);
  return json({ error: "前に違う終わり方を受けています" }, 409);
}
