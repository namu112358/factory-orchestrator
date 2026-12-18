import { DIRECTOR_NAME } from "../director/contract.ts";
import { JOB_GUIDES } from "../flow/guides.ts";
import { checkKey, credential } from "../ingest/ingest.ts";
import { reject, rejectJson } from "../ingest/rejection.ts";
import { claimBranch } from "../repository/core/naming.ts";
import { namingOf } from "../repository/naming.ts";
import { parseOwnerInput } from "./core/owner.ts";
import { parseClaimInput, parseDoneInput } from "./core/run.ts";

const json = (body: unknown, status = 200) => Response.json(body, { status });

const CLAIM_KEY_HEADER = "x-factory-claim-key";
const DONE_TOKEN_HEADER = "x-factory-done-token";

const BAD_BODY = Symbol("bad-body");
async function readJson(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    return BAD_BODY;
  }
}

const badInput = (raw: unknown) =>
  rejectJson("本文の形が合いません", 400, raw === BAD_BODY ? "bad-body" : "bad-shape");

/**
 * POST /claim: 鍵（ROUTINE_CLAIM_KEY）は `X-Factory-Claim-Key` で受ける（無ければ `Authorization: Bearer`）。
 * 本文は `{ "issue": 7, "run": 2, "session_id": "<任意>" }`。session_id は routine_claims に残し、
 * OpenTelemetry の記録（otel_events.session_id）を Issue と回に結ぶのに使う。
 * 取れなくても 200（「何もせずに終える」を返す）。
 * 取れたら、手順の文（`guides`。docs/jobs/ のファイル名 → 中身）も返す。Routine は、リポジトリの docs/jobs/ ではなく、これを読む。
 * 仕事の手順は互いを参照するので、仕事ごとに絞らず全部を返す（Routine は答えをファイルに置き、要る手順だけを取り出して読む）。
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
    guides: JOB_GUIDES,
  });
}

/**
 * POST /done: 合言葉（`/claim` が返した token）は `X-Factory-Done-Token` で受ける（無ければ `Authorization: Bearer`）。
 * 任意の `prereview`（push の前のレビューの結果）は、形の合う項目だけを D1 に残し、合わない値は捨てて `/done` そのものは受ける。
 * 任意の `comment_id`（問いを書いたコメントの番号）は、指揮が答え待ちの入りに持ち、人の番の DM に文を出すのに使う（形が合わなければ捨てる）。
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
    // Routine が見分けて failed で呼び直せるよう、理由を本文に入れる
    const body = { error: "終わり方が、この回の仕事に合いません", reason: "mismatch" };
    return reject(Response.json(body, { status: 409 }), "mismatch");
  }
  return rejectJson("前に違う終わり方を受けています", 409, "conflict");
}

/**
 * POST /owner: セッションが、回の持ち主として、まだ外へ送ってよいかを答える（`.claude/hooks/owner-guard.mjs` が聞く）。
 * 鍵は `/claim` と同じ。`/claim` で名乗った session_id で引く（読むだけ。番は動かさない）。答えはいずれも 200。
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
