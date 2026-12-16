import { parseLimits, parsePorts, type LimitVars, type Limits, type Ports } from "./core/ports.ts";

/**
 * 人ごとの起動の口（秘密の値 ROUTINE_FIRE_PORTS）と、枠の設定（WIP_LIMIT_PER_OWNER・WIP_LIMIT_TOTAL）を環境変数から読む
 * （Issue #125。docs/routines.md）。どれも任意なので、生成した Env の型には無い（wrangler.jsonc に書かない。無ければ既定）。
 * 合わない値は使わずに既定にし、記録に出す（ログイン名・URL・トークンは出さない）。
 * 関門と起動のたびに呼ばれるので、読んだ結果を値ごとに覚え、同じ値の誤りは 1 回だけ記録に出す（値が替わったら読み直して出す）
 */
let portsMemo: { raw: string | undefined; ports: Ports } | null = null;
let limitsMemo: { key: string; limits: Limits } | null = null;

export function portsOf(env: object): Ports {
  const raw = str((env as { ROUTINE_FIRE_PORTS?: unknown }).ROUTINE_FIRE_PORTS);
  if (portsMemo && portsMemo.raw === raw) return portsMemo.ports;
  const { ports, problems } = parsePorts(raw);
  for (const problem of problems) console.error(`起動の口の設定: ${problem}`);
  portsMemo = { raw, ports };
  return ports;
}

export function limitsOf(env: object): Limits {
  const vars = env as LimitVars;
  const input = {
    WIP_LIMIT_PER_OWNER: str(vars.WIP_LIMIT_PER_OWNER),
    WIP_LIMIT_TOTAL: str(vars.WIP_LIMIT_TOTAL),
  };
  const key = JSON.stringify(input);
  if (limitsMemo && limitsMemo.key === key) return limitsMemo.limits;
  const { limits, problems } = parseLimits(input);
  for (const problem of problems) console.error(`枠の設定: ${problem}。既定を使います`);
  limitsMemo = { key, limits };
  return limits;
}

/** 既定の口（ROUTINE_FIRE_URL・ROUTINE_FIRE_TOKEN）が両方あるか */
export function hasDefaultPort(env: { ROUTINE_FIRE_URL?: string; ROUTINE_FIRE_TOKEN?: string }) {
  return !!env.ROUTINE_FIRE_URL && !!env.ROUTINE_FIRE_TOKEN;
}

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
