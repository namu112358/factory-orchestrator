import { claimBranch } from "./core/naming.ts";
import { parseOwnerInput } from "./core/owner.ts";
import { parseClaimInput, parseDoneInput } from "./core/run.ts";
import { DIRECTOR_NAME } from "./director.ts";
import { checkKey, credential } from "./ingest.ts";
import { namingOf } from "./naming.ts";
import { reject, rejectJson } from "./rejection.ts";

const json = (body: unknown, status = 200) => Response.json(body, { status });

/** 合言葉を受けるヘッダ（`/claim` の鍵・`/done` の合言葉） */
export const CLAIM_KEY_HEADER = "x-factory-claim-key";
export const DONE_TOKEN_HEADER = "x-factory-done-token";

/** 本文を JSON として読む。読めなければ BAD_BODY */
const BAD_BODY = Symbol("bad-body");
async function readJson(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    return BAD_BODY;
  }
}

/** 本文の形が合わないときの 400。JSON として読めなければ bad-body、読めたが形が違えば bad-shape */
const badInput = (raw: unknown) =>
  rejectJson("本文の形が合いません", 400, raw === BAD_BODY ? "bad-body" : "bad-shape");

/**
 * POST /claim: Routine が回を取る。鍵（ROUTINE_CLAIM_KEY）は `X-Factory-Claim-Key` で受ける（無ければ `Authorization: Bearer`）。
 * 時間の差が出ない比べ方で確かめる。
 * 本文は `{ "issue": 7, "run": 2, "session_id": "<任意。セッションの ID>" }`。session_id は routine_claims に残し、
 * OpenTelemetry の記録（otel_events.session_id）を Issue と回に結ぶのに使う。
 * 取れたのが先の 1 つなら、仕事の中身と、その回だけに効く合言葉を返す。branch は Routine が切る・探すブランチの名前、
 * base は PR の向き先（どちらも名前の設定から作る。Issue #121。docs/naming.md）。branch は、その Issue の開いている PR があれば
 * その PR のブランチ、無ければ設定の先頭の形に回の持ち主のログイン名を入れたもの（Issue #125。core/naming.ts の claimBranch）。
 * 取れなければ「何もせずに終える」を返す（どちらも 200）。
 */
export async function handleClaim(request: Request, env: Env): Promise<Response> {
  const keyFailure = await checkKey(env.ROUTINE_CLAIM_KEY, credential(request, CLAIM_KEY_HEADER));
  if (keyFailure) return rejectJson("認められません", 401, keyFailure);
  const raw = await readJson(request);
  const input = parseClaimInput(raw);
  if (!input) return badInput(raw);
  const result = await env.DIRECTOR.getByName(DIRECTOR_NAME).claim(input);
  if (!result.claimed) return json({ claimed: false, action: "exit" });
  const naming = namingOf(env);
  return json({
    claimed: true,
    action: "work",
    issue: input.issue,
    run: input.run,
    job: result.job,
    branch: claimBranch(input.issue, naming, { pullRef: result.pullRef, login: result.owner }),
    base: naming.baseBranch,
    token: result.token,
    done_url: new URL("/done", request.url).href,
  });
}

/**
 * POST /done: Routine が終わり方を知らせる。合言葉（`/claim` が返した token）は `X-Factory-Done-Token` で受ける
 * （無ければ `Authorization: Bearer`）。
 * 本文は `{ "issue": 7, "run": 2, "outcome": "pr-created" | "refined" | "refined-interactive" | "fixed" | "blocked" | "failed" }`。
 * 任意で `"prereview": { "rounds": 2, "rejections": 1, "result": "passed" | "skipped" | "gave-up", "blocking": 3 }`
 * （push の前のレビューの結果。Issue #68）。形の合う項目だけを D1 に残し、合わない値は捨てて `/done` そのものは受ける。
 * 合言葉が合わなければ 401、回が古い・前に違う終わり方を受けた・終わり方が回の仕事に合わない（例: リファインメントの回の pr-created）ときは 409。
 * 同じ `/done` を 2 回受けても、答えは同じ。
 */
export async function handleDone(request: Request, env: Env): Promise<Response> {
  const token = credential(request, DONE_TOKEN_HEADER);
  if (!token) return rejectJson("認められません", 401, "no-key");
  const raw = await readJson(request);
  const input = parseDoneInput(raw);
  if (!input) return badInput(raw);
  const result = await env.DIRECTOR.getByName(DIRECTOR_NAME).finish({ ...input, token });
  if (result.ok)
    return json({ done: true, issue: input.issue, run: input.run, outcome: result.outcome });
  if (result.reason === "unauthorized") return rejectJson("認められません", 401, "bad-key");
  if (result.reason === "stale") return rejectJson("回が古いので受けません", 409, "stale");
  if (result.reason === "mismatch") {
    // Routine が見分けて failed で呼び直せるよう、理由を本文に入れる（ほかの 409 の本文は今までのまま）
    const body = { error: "終わり方が、この回の仕事に合いません", reason: "mismatch" };
    return reject(Response.json(body, { status: 409 }), "mismatch");
  }
  return rejectJson("前に違う終わり方を受けています", 409, "conflict");
}

/**
 * POST /owner: セッションが、回の持ち主として、まだ外へ送ってよいかを答える（Issue #65。`.claude/hooks/owner-guard.mjs` が聞く）。
 * 鍵は `/claim` と同じ（`X-Factory-Claim-Key`。無ければ `Authorization: Bearer`）。
 * 本文は `{ "session_id": "...", "env_session_id": "<任意>" }`。`/claim` で名乗った session_id で引く（読むだけ。番は動かさない）。
 * 答えは `{ "owner": "current" | "stale" | "unknown" }`（いずれも 200）。
 */
export async function handleOwner(request: Request, env: Env): Promise<Response> {
  const keyFailure = await checkKey(env.ROUTINE_CLAIM_KEY, credential(request, CLAIM_KEY_HEADER));
  if (keyFailure) return rejectJson("認められません", 401, keyFailure);
  const raw = await readJson(request);
  const input = parseOwnerInput(raw);
  if (!input) return badInput(raw);
  const owner = await env.DIRECTOR.getByName(DIRECTOR_NAME).owner(input.sessionIds);
  return json({ owner });
}
