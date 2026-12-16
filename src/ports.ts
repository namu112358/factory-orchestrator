import { parseLimits, parsePorts, type LimitVars, type Limits, type Ports } from "./core/ports.ts";

/**
 * 人ごとの起動の口（秘密の値 ROUTINE_FIRE_PORTS）と、枠の設定（WIP_LIMIT_PER_OWNER・WIP_LIMIT_TOTAL）を環境変数から読む
 * （Issue #125。docs/routines.md）。どれも任意なので、生成した Env の型には無い（wrangler.jsonc に書かない。無ければ既定）。
 * 合わない値は使わずに既定にし、記録に出す（ログイン名・URL・トークンは出さない）
 */
export function portsOf(env: object): Ports {
  const { ports, problems } = parsePorts(
    str((env as { ROUTINE_FIRE_PORTS?: unknown }).ROUTINE_FIRE_PORTS),
  );
  for (const problem of problems) console.error(`起動の口の設定: ${problem}`);
  return ports;
}

export function limitsOf(env: object): Limits {
  const vars = env as LimitVars;
  const { limits, problems } = parseLimits({
    WIP_LIMIT_PER_OWNER: str(vars.WIP_LIMIT_PER_OWNER),
    WIP_LIMIT_TOTAL: str(vars.WIP_LIMIT_TOTAL),
  });
  for (const problem of problems) console.error(`枠の設定: ${problem}。既定を使います`);
  return limits;
}

/** 既定の口（ROUTINE_FIRE_URL・ROUTINE_FIRE_TOKEN）が両方あるか */
export function hasDefaultPort(env: { ROUTINE_FIRE_URL?: string; ROUTINE_FIRE_TOKEN?: string }) {
  return !!env.ROUTINE_FIRE_URL && !!env.ROUTINE_FIRE_TOKEN;
}

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
