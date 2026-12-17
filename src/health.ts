import { isShadow } from "./director-contract.ts";

const SHA = /^[0-9a-f]{4,40}$/;

/** GIT_SHA は任意なので、生成した Env の型には無い */
export type HealthEnv = Pick<Env, "DIRECTOR_MODE"> & {
  /** 配った commit の短い SHA（`wrangler deploy --var GIT_SHA:...` で渡す。wrangler.jsonc には書かない） */
  GIT_SHA?: string;
};

/** env をそのまま返さない */
export type Health = {
  status: "ok";
  version: string;
  mode: "live" | "shadow";
  engine: "plan";
};

/** 無い・空・形が合わないときは "unknown" */
export function versionOf(value: string | undefined): string {
  return typeof value === "string" && SHA.test(value) ? value : "unknown";
}

/** mode は正規化した値だけを返す（生の値は返さない） */
export function healthOf(env: HealthEnv): Health {
  return {
    status: "ok",
    version: versionOf(env.GIT_SHA),
    mode: isShadow(env.DIRECTOR_MODE) ? "shadow" : "live",
    engine: "plan",
  };
}

/** 鍵なしで答える */
export function handleHealth(_request: Request, env: Env): Response {
  return Response.json(healthOf(env as unknown as HealthEnv));
}
