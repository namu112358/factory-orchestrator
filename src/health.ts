import { engineOf, type Engine } from "./core/plan-ledger.ts";
import { isShadow } from "./director.ts";

/** 配るときに渡す commit の短い SHA の形（Issue #189） */
const SHA = /^[0-9a-f]{4,40}$/;

/** `/health` が読む設定。GIT_SHA・DIRECTOR_ENGINE は任意なので、生成した Env の型には無い */
export type HealthEnv = Pick<Env, "DIRECTOR_MODE"> & {
  /** 配った commit の短い SHA（`wrangler deploy --var GIT_SHA:...` で渡す。wrangler.jsonc には書かない） */
  GIT_SHA?: string;
  /** 指揮の決め方（"plan" のときだけ plan。docs/plan-engine.md） */
  DIRECTOR_ENGINE?: string;
};

/** `GET /health` の本文。この 4 つだけを返す（env をそのまま返さない） */
export type Health = {
  status: "ok";
  version: string;
  mode: "live" | "shadow";
  engine: Engine;
};

/** 設定 GIT_SHA を読む。形（小文字の 16 進で 4〜40 文字）に合うときだけその値。無い・空・合わないときは "unknown" */
export function versionOf(value: string | undefined): string {
  return typeof value === "string" && SHA.test(value) ? value : "unknown";
}

/** `GET /health` の本文を作る。mode・engine は正規化した値だけを返す（生の値は返さない） */
export function healthOf(env: HealthEnv): Health {
  return {
    status: "ok",
    version: versionOf(env.GIT_SHA),
    mode: isShadow(env.DIRECTOR_MODE) ? "shadow" : "live",
    engine: engineOf(env.DIRECTOR_ENGINE),
  };
}

/** `GET /health`。鍵なしで、配られている版と指揮の動き方を返す（Issue #189） */
export function handleHealth(_request: Request, env: Env): Response {
  return Response.json(healthOf(env as unknown as HealthEnv));
}
