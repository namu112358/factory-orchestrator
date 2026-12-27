import { isPaused } from "../director/contract.ts";
import { registryUnavailable, rejectJson } from "../ingest/rejection.ts";
import { directorOf, scopeOfPrefix } from "../repository/scope.ts";
import { claimTarget, parseRefuseInput, type RefuseInput } from "./core/refuse.ts";
import { badInput, readJson } from "./routine.ts";

/** 起動の文の claim_url が指すリポジトリの環境変数 */
async function scopeOfClaim({ claimUrl }: RefuseInput, env: Env): Promise<Env | Response> {
  const target = claimTarget(claimUrl, env.WORKER_PUBLIC_URL);
  const scoped = target === null ? "unknown" : await scopeOfPrefix(env, target.repository);
  if (scoped === "unknown") return rejectJson("この Worker の回ではありません", 404, "not-found");
  return scoped === "unavailable" ? registryUnavailable() : scoped;
}

/**
 * POST /refuse: 起動したセッションが、宛先（リポジトリか claim_url）が合わないので回を取らずに終えた、と知らせる。
 * セッションが確かめられる送り先は自分の環境の Worker だけなので、鍵も生の札も受けず、札の SHA-256 でその起動のセッションかを
 * 確かめる（ハッシュでは `/claim` を通れない）。どのリポジトリの回かは、呼ばれたパスではなく本文の claim_url で決める
 */
export async function handleRefuse(request: Request, env: Env): Promise<Response> {
  const raw = await readJson(request);
  const input = parseRefuseInput(raw);
  if (!input) return badInput(raw);
  const scoped = await scopeOfClaim(input, env);
  if (scoped instanceof Response) return scoped;
  const { issue, run, tokenHash } = input;
  const director = directorOf(scoped);
  const result = isPaused(scoped.DIRECTOR_MODE)
    ? "stale"
    : await director.refuse({ issue, run, tokenHash });
  if (result === "unauthorized") return rejectJson("認められません", 401, "bad-key");
  return Response.json({ refused: result === "refused" });
}
