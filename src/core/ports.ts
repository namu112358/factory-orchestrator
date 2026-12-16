/**
 * 人ごとの起動の口と、人ごとの枠の設定（Issue #125。親の Issue #120 の A2・A3。docs/routines.md）。
 *
 * 起動の口: 秘密の値 ROUTINE_FIRE_PORTS（JSON。ログイン名 → Routine の起動の URL とトークン）。登録の無い人は、今の 1 つの口
 * （ROUTINE_FIRE_URL・ROUTINE_FIRE_TOKEN。既定の口）で起動する。既定の口も無ければ、起動せずに人の番にする。
 * 枠: WIP_LIMIT_PER_OWNER（人ごとの作業中の上限。既定 3）・WIP_LIMIT_TOTAL（全体の作業中の上限。既定は無し）。
 *
 * core は環境変数を読まない。Worker（src/ports.ts）が文字列を渡し、できた値を指揮と起動の受け手に渡す。
 */
import { login, loginKey } from "./person.ts";
import { WIP_LIMIT } from "./rules.ts";

/** Routine の起動の口（URL とトークン）。トークンは秘密の値なので、記録に出さない */
export type RoutinePort = { url: string; token: string };

/** 人ごとの起動の口（鍵はログイン名を小文字にしたもの） */
export type Ports = ReadonlyMap<string, RoutinePort>;

/** 既定の口（ROUTINE_FIRE_URL・ROUTINE_FIRE_TOKEN）を表す口の名前。人の口は `login:<小文字のログイン名>` */
export const DEFAULT_PORT = "default";

/** 人の口の名前 */
export const personPort = (name: string): string => `login:${loginKey(name)}`;

/** 起動の URL（https だけ） */
function fireUrl(v: unknown): string | null {
  if (typeof v !== "string") return null;
  try {
    return new URL(v).protocol === "https:" ? v : null;
  } catch {
    return null;
  }
}

/**
 * ROUTINE_FIRE_PORTS を読む。形は `{ "<ログイン名>": { "url": "https://…/fire", "token": "…" }, … }`。
 * 空・無しなら口は無い（みな既定の口）。JSON として読めない・形の合わない人の行は使わず、problems に理由を残す
 * （理由にはログイン名も値も入れない。何番めの行かだけ）。同じ人（大文字と小文字の違いだけ）が 2 つあれば、後のものを捨てる
 */
export function parsePorts(raw: string | undefined): { ports: Ports; problems: string[] } {
  const ports = new Map<string, RoutinePort>();
  const problems: string[] = [];
  const text = (raw ?? "").trim();
  if (text === "") return { ports, problems };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ports, problems: ["ROUTINE_FIRE_PORTS が JSON として読めません"] };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ports, problems: ["ROUTINE_FIRE_PORTS がオブジェクトではありません"] };
  }
  Object.entries(parsed as Record<string, unknown>).forEach(([name, value], i) => {
    const entry =
      typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
    const url = fireUrl(entry?.["url"]);
    const token = entry?.["token"];
    const who = login(name);
    if (who === null || url === null || typeof token !== "string" || token.trim() === "") {
      problems.push(`ROUTINE_FIRE_PORTS の ${i + 1} 番めの行の形が合いません`);
      return;
    }
    if (ports.has(loginKey(who))) {
      problems.push(`ROUTINE_FIRE_PORTS の ${i + 1} 番めの行は、同じ人が前にあるので使いません`);
      return;
    }
    ports.set(loginKey(who), { url, token: token.trim() });
  });
  return { ports, problems };
}

/**
 * 回の持ち主の起動の口の名前を決める。登録のある人はその人の口、無い人（持ち主が分からないときも）は既定の口。
 * 既定の口も無ければ null（起動せずに人の番にする）。logins は登録のある人（小文字）
 */
export function choosePort(
  owner: string | null,
  logins: ReadonlySet<string>,
  hasDefault: boolean,
): string | null {
  if (owner !== null && logins.has(loginKey(owner))) return personPort(owner);
  return hasDefault ? DEFAULT_PORT : null;
}

/** 口の名前から、起動の URL とトークンを引く（無ければ null） */
export function portOf(
  port: string,
  ports: Ports,
  fallback: { url?: string; token?: string },
): RoutinePort | null {
  if (port === DEFAULT_PORT) {
    return fallback.url && fallback.token ? { url: fallback.url, token: fallback.token } : null;
  }
  const key = port.startsWith("login:") ? port.slice("login:".length) : null;
  return key === null ? null : (ports.get(key) ?? null);
}

/**
 * 枠の設定。perOwner: 人ごとの作業中（AI の番と、Approve 待ちでない外の番）の上限・total: 全体の作業中の上限（null は上限無し）
 */
export type Limits = { perOwner: number; total: number | null };

export const DEFAULT_LIMITS: Limits = { perOwner: WIP_LIMIT, total: null };

/** 枠の設定の環境変数（どれも秘密でない。空・無しなら既定） */
export type LimitVars = { WIP_LIMIT_PER_OWNER?: string; WIP_LIMIT_TOTAL?: string };

const count = (raw: string | undefined): number | null | undefined => {
  const v = (raw ?? "").trim();
  if (v === "") return undefined;
  return /^[1-9][0-9]{0,3}$/.test(v) ? Number(v) : null;
};

/** 枠の設定を読む。1 から 9999 の整数だけ。合わない値は使わず既定にし、problems に理由を残す */
export function parseLimits(vars: LimitVars): { limits: Limits; problems: string[] } {
  const problems: string[] = [];
  const perOwner = count(vars.WIP_LIMIT_PER_OWNER);
  const total = count(vars.WIP_LIMIT_TOTAL);
  if (perOwner === null) problems.push("WIP_LIMIT_PER_OWNER が合いません");
  if (total === null) problems.push("WIP_LIMIT_TOTAL が合いません");
  return {
    limits: {
      perOwner: perOwner ?? DEFAULT_LIMITS.perOwner,
      total: total ?? DEFAULT_LIMITS.total,
    },
    problems,
  };
}
