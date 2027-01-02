import { isPaused } from "../director/contract.ts";
import { credential } from "../ingest/ingest.ts";
import { reject, rejectJson } from "../ingest/rejection.ts";
import { repositoryOf } from "../repository/repository.ts";
import { directorOf } from "../repository/scope.ts";
import type { RunAccount } from "./account-rest-store.ts";
import { sha256 } from "./claim-store.ts";
import { parseUsageInput, usagesOf, type WindowUsage } from "./core/account-usage.ts";
import { badInput, DONE_TOKEN_HEADER, readJson } from "./routine.ts";

/** 書いた枠の名前を返す。今ある行のほうが新しければ書かない */
async function storeUsages(
  env: Env,
  { owner, account }: RunAccount,
  usages: readonly WindowUsage[],
  now: number,
): Promise<string[]> {
  if (usages.length === 0) return [];
  const upsert = env.DB.prepare(
    `INSERT INTO account_usages
       (repository, owner, account, usage_window, utilization, resets_at, read_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT DO UPDATE SET utilization = excluded.utilization, resets_at = excluded.resets_at,
       read_at = excluded.read_at
     WHERE excluded.read_at >= account_usages.read_at
     RETURNING usage_window`,
  );
  const repository = repositoryOf(env).toLowerCase();
  const results = await env.DB.batch<{ usage_window: string }>(
    usages.map((u) =>
      upsert.bind(repository, owner, account, u.window, u.utilization, u.resetsAt, now),
    ),
  );
  return results.flatMap((r) => r.results.map((row) => row.usage_window));
}

/** 受けてよい回なら、起動した口のアカウント（残せない口の回は null） */
async function accountOf(
  env: Env,
  { issue, run }: { issue: number; run: number },
  token: string,
): Promise<Response | RunAccount | null> {
  const found = await directorOf(env).runAccount({ issue, run, given: await sha256(token) });
  if (found === null) return rejectJson("認められません", 401, "bad-key");
  if (found.owner === "current" && !isPaused(env.DIRECTOR_MODE)) return found.account;
  // 回が 409 の理由を見分けられるよう、本文にも入れる
  const body = { error: "回が古いので受けません", reason: "stale" };
  return reject(Response.json(body, { status: 409 }), "stale");
}

async function record(
  env: Env,
  account: RunAccount,
  windows: unknown,
  now: number,
): Promise<Response> {
  try {
    const recorded = await storeUsages(env, account, usagesOf(windows, now), now);
    return Response.json({ recorded });
  } catch (error) {
    console.error("アカウントの使用量を D1 に書けませんでした", error);
    return Response.json({ error: "記録できませんでした", reason: "not-stored" }, { status: 503 });
  }
}

/**
 * POST /usage: 回が、自分のアカウントの使用量を知らせる（docs/design/routines.md の「アカウントの使用量を残す」）。
 * 合言葉は `/done` と同じ。どの答えでも、番・期限・回の終わりには触らない
 */
export async function handleUsage(request: Request, env: Env): Promise<Response> {
  // 待った後に取ると、先に届いた古い知らせが、後に届いた値を上書きする
  const now = Date.now();
  const token = credential(request, DONE_TOKEN_HEADER);
  if (!token) return rejectJson("認められません", 401, "no-key");
  const raw = await readJson(request);
  const input = parseUsageInput(raw);
  if (!input) return badInput(raw);
  const account = await accountOf(env, input, token);
  if (account instanceof Response) return account;
  return account === null
    ? Response.json({ recorded: [] })
    : record(env, account, input.windows, now);
}
