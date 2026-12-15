import { parseClaimInput, parseDoneInput } from "./core/run.ts";
import { DIRECTOR_NAME } from "./director.ts";
import { sameKey } from "./ingest.ts";

const json = (body: unknown, status = 200) => Response.json(body, { status });

function bearer(request: Request): string | null {
  const auth = request.headers.get("authorization");
  return auth?.startsWith("Bearer ") ? auth.slice("Bearer ".length) : null;
}

async function readJson(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    return undefined;
  }
}

/**
 * POST /claim: Routine が回を取る。`Authorization: Bearer <ROUTINE_CLAIM_KEY>` を、時間の差が出ない比べ方で確かめる。
 * 本文は `{ "issue": 7, "run": 2 }`。取れたのが先の 1 つなら、仕事の中身と、その回だけに効く合言葉を返す。
 * 取れなければ「何もせずに終える」を返す（どちらも 200）。
 */
export async function handleClaim(request: Request, env: Env): Promise<Response> {
  if (!(await sameKey(env.ROUTINE_CLAIM_KEY, bearer(request)))) {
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
 * POST /done: Routine が終わり方を知らせる。`Authorization: Bearer <合言葉>`（`/claim` が返した token）。
 * 本文は `{ "issue": 7, "run": 2, "outcome": "pr-created" | "blocked" | "failed" }`。
 * 合言葉が合わなければ 401、回が古い・前に違う終わり方を受けたときは 409。同じ `/done` を 2 回受けても、答えは同じ。
 */
export async function handleDone(request: Request, env: Env): Promise<Response> {
  const token = bearer(request);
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
