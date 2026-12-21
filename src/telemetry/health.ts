import { isPaused, isShadow } from "../director/contract.ts";

const SHA = /^[0-9a-f]{4,40}$/u;

/** GIT_SHA は任意なので、生成した Env の型には無い */
type HealthEnv = Pick<Env, "DIRECTOR_MODE"> & {
  /** 配った commit の SHA（`wrangler deploy --var GIT_SHA:...` で渡す。wrangler.jsonc には書かない） */
  GIT_SHA?: string;
};

/** env をそのまま返さない */
type Health = {
  status: "ok";
  version: string;
  mode: "live" | "shadow" | "paused";
  engine: "plan";
};

/** 無い・空・形が合わないときは "unknown" */
function versionOf(value: string | undefined): string {
  return typeof value === "string" && SHA.test(value) ? value : "unknown";
}

/** 生の値は返さない */
function modeOf(value: string | undefined): Health["mode"] {
  if (isPaused(value)) return "paused";
  return isShadow(value) ? "shadow" : "live";
}

function healthOf(env: HealthEnv): Health {
  return {
    status: "ok",
    version: versionOf(env.GIT_SHA),
    mode: modeOf(env.DIRECTOR_MODE),
    engine: "plan",
  };
}

/** 鍵なしで答える */
export function handleHealth(_request: Request, env: Env): Response {
  return Response.json(healthOf(env as unknown as HealthEnv));
}
