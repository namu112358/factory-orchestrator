/**
 * 人ごとの起動の口と、人ごとの枠の設定（Issue #125・#128。親の Issue #120 の A2・A3。docs/routines.md）。
 *
 * 起動の口: 人ごとの秘密の値 `ROUTINE_FIRE_PORTS_<ログイン名>`（ログイン名は大文字にし、`-` を `_` に替える）が、その人の口の並び
 * （JSON。Routine の起動の URL とトークン）を持つ。並びの順が、試す順。1 人に FIRE_PORTS_PER_OWNER（既定 3）まで。
 * 登録の無い人は、既定の口の並び（ROUTINE_FIRE_URL・ROUTINE_FIRE_TOKEN を 1 つめに、ROUTINE_FIRE_PORTS_DEFAULT を後ろに）で起動する。
 * 人の口がどれも使えなくても、既定の口には移らない（ほかの人のアカウントで起動しない）。どの口も無ければ、起動せずに人の番にする。
 * 枠: WIP_LIMIT_PER_OWNER（人ごとの作業中の上限。既定 3）・WIP_LIMIT_TOTAL（全体の作業中の上限。既定は無し）。
 *
 * core は環境変数を読まない。Worker（src/ports.ts）が文字列を渡し、できた値を指揮と起動の受け手に渡す。
 */
import { backoffSeconds, MAX_FIRE_FAILURES } from "./dispatch.ts";
import { login, loginKey } from "./person.ts";
import { WIP_LIMIT } from "./rules.ts";

/** Routine の起動の口（URL とトークン）。トークンは秘密の値なので、記録に出さない */
export type RoutinePort = { url: string; token: string };

/**
 * 並びの中の 1 つの口。index: 値（JSON）の中の位置（0 から。既定の口の並びは ROUTINE_FIRE_URL が 0、控えの 1 番めが 1）。
 * 口の名前の番号（`#<index + 1>`）はこの位置から作るので、形の合わない口を飛ばしても、D1 の番号と JSON の中の位置がずれない
 */
export type PortSlot = { index: number; port: RoutinePort };

/**
 * 起動の口の帳面。people: 人ごとの口の並び（鍵はログイン名を小文字にしたもの。値はあるのに使える口が無い人は、空の並び）・
 * fallback: 既定の口の並び（登録の無い人が使う。空なら既定の口は無い）
 */
export type PortBook = {
  people: ReadonlyMap<string, readonly PortSlot[]>;
  fallback: readonly PortSlot[];
};

/** 人ごとの口の秘密の値の名前の頭 */
export const PORTS_PREFIX = "ROUTINE_FIRE_PORTS_";
/** 既定の口の控えの秘密の値の名前 */
export const DEFAULT_PORTS_NAME = `${PORTS_PREFIX}DEFAULT`;

/** 1 人の口の数の上限の既定（FIRE_PORTS_PER_OWNER） */
export const DEFAULT_PORTS_PER_OWNER = 3;

/**
 * 口の名前の材料。owner: 人の口なら小文字のログイン名・既定の口なら null。index: 並びの何番め（0 から）。
 * 種類（Issue #129 の refine・implement）を足すときは、ここに足し、formatPort・parsePort だけを直す
 */
export type PortRef = { owner: string | null; index: number };

/** 既定の口の並びの 1 つめを表す口の名前 */
export const DEFAULT_PORT = "default";

/**
 * 口の名前（D1 の routine_fire_attempts.port に残す。URL とトークンは入れない）。既定の口は `default`、人の口は
 * `login:<小文字のログイン名>`。2 つめからは、後ろに `#<何番め>` を付ける（例 `login:dev-a#2`・`default#3`）
 */
export function formatPort(ref: PortRef): string {
  const base = ref.owner === null ? DEFAULT_PORT : `login:${loginKey(ref.owner)}`;
  return ref.index === 0 ? base : `${base}#${ref.index + 1}`;
}

/** 口の名前を材料に戻す（formatPort の逆。形の合わない名前は null） */
export function parsePort(name: string): PortRef | null {
  const m = /^(?:default|login:([^#/]+))(?:#([2-9]|[1-9][0-9]))?$/.exec(name);
  if (!m) return null;
  return { owner: m[1] ?? null, index: m[2] === undefined ? 0 : Number(m[2]) - 1 };
}

/** その人の秘密の値の名前（`dev-a` → `ROUTINE_FIRE_PORTS_DEV_A`） */
export const portsVarName = (name: string): string =>
  `${PORTS_PREFIX}${name.toUpperCase().replaceAll("-", "_")}`;

/**
 * 秘密の値の名前の後ろ（`DEV_A`）から、ログイン名（小文字。`dev-a`）を戻す。大文字・数字・`_` だけの形でなければ null。
 * GitHub のログイン名に `_` は使えないので、`-` と `_` の入れ替えで重ならない
 */
export function loginOfVarSuffix(suffix: string): string | null {
  if (!/^[A-Z0-9_]+$/.test(suffix)) return null;
  const who = login(suffix.toLowerCase().replaceAll("_", "-"));
  return who === null ? null : loginKey(who);
}

/** 起動の URL（https だけ） */
function fireUrl(v: unknown): string | null {
  if (typeof v !== "string") return null;
  try {
    return new URL(v).protocol === "https:" ? v : null;
  } catch {
    return null;
  }
}

/** 1 つの口の形（url は https・token は空でない）。合わなければ null */
function routinePort(v: unknown): RoutinePort | null {
  const entry =
    typeof v === "object" && v !== null && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : null;
  const url = fireUrl(entry?.["url"]);
  const token = entry?.["token"];
  if (url === null || typeof token !== "string" || token.trim() === "") return null;
  return { url, token: token.trim() };
}

/**
 * 口の並びの値を読む。形は `[{ "url": "https://…/fire", "token": "…" }, …]`（1 組だけなら `{ "url": …, "token": … }` でもよい）。
 * 上限（limit）は値の中の位置で切る（形の合わない口も 1 つに数える）。offset: 並びの中で、この値の 1 番めの位置（既定の控えは 1）。
 * 形の合わない口・上限を超えた口は使わず、problems に理由を残す。
 * 理由は what（だれの値かを言う文。ログイン名を入れない）と何番めかだけ（URL・トークンは入れない）。
 * 人の値も既定の控えも、ここで読む（種類ごとの並び `{ "refine": [...], "implement": [...] }`（Issue #129）を足すときは、ここで分ける）
 */
function parseList(
  raw: string,
  what: string,
  limit: number,
  offset = 0,
): { slots: PortSlot[]; problems: string[] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { slots: [], problems: [`${what}が JSON として読めません`] };
  }
  const items = Array.isArray(parsed) ? parsed : [parsed];
  if (items.length === 0) return { slots: [], problems: [`${what}に口がありません`] };
  const slots: PortSlot[] = [];
  const problems: string[] = [];
  items.forEach((item, i) => {
    const index = offset + i;
    if (index >= limit) {
      problems.push(`${what}の ${i + 1} 番めの口は、上限（${limit}）を超えるので使いません`);
      return;
    }
    const port = routinePort(item);
    if (port === null) {
      problems.push(`${what}の ${i + 1} 番めの口の形が合いません`);
      return;
    }
    slots.push({ index, port });
  });
  return { slots, problems };
}

/**
 * 起動の口の設定（環境変数の文字列）。people: `ROUTINE_FIRE_PORTS_` で始まる値（DEFAULT を除く）の名前の後ろと中身・
 * defaultUrl・defaultToken: ROUTINE_FIRE_URL・ROUTINE_FIRE_TOKEN・defaultList: ROUTINE_FIRE_PORTS_DEFAULT・
 * perOwner: FIRE_PORTS_PER_OWNER・legacy: #125 の ROUTINE_FIRE_PORTS が置かれているか（読まない）
 */
export type PortVars = {
  people: ReadonlyArray<readonly [suffix: string, raw: string]>;
  defaultUrl?: string;
  defaultToken?: string;
  defaultList?: string;
  perOwner?: string;
  legacy?: boolean;
};

/**
 * 起動の口の帳面を作る。合わないものは使わず、problems に理由を残す（ログイン名・URL・トークンは入れない。人は、名前の順で何人めか）。
 * 人の値が壊れていても（JSON が読めない・使える口が 1 つも無い）、ほかの人には響かない。その人は「登録はあるが使える口が無い」
 * として空の並びにし、起動せずに人の番にする（既定の口はほかの人のアカウントなので、本人が登録したつもりの Issue をそこで起動しない）
 */
export function parsePortBook(vars: PortVars): { book: PortBook; problems: string[] } {
  const problems: string[] = [];
  const perOwnerRaw = (vars.perOwner ?? "").trim();
  let limit = DEFAULT_PORTS_PER_OWNER;
  if (perOwnerRaw !== "") {
    if (/^[1-9][0-9]?$/.test(perOwnerRaw)) limit = Number(perOwnerRaw);
    else
      problems.push(
        `FIRE_PORTS_PER_OWNER が合いません。既定（${DEFAULT_PORTS_PER_OWNER}）を使います`,
      );
  }
  if (vars.legacy) {
    problems.push(
      "ROUTINE_FIRE_PORTS は読みません（人ごとの ROUTINE_FIRE_PORTS_<ログイン名> に分けてください）",
    );
  }
  const people = new Map<string, readonly PortSlot[]>();
  const sorted = [...vars.people].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  sorted.forEach(([suffix, raw], i) => {
    const what = `人ごとの口の値の ${i + 1} 人め（名前の順）`;
    const key = loginOfVarSuffix(suffix);
    if (key === null) {
      problems.push(`${what}の名前の形が合いません`);
      return;
    }
    const read = parseList(raw.trim(), what, limit);
    problems.push(...read.problems);
    if (read.slots.length === 0)
      problems.push(`${what}に使える口が無いので、その人の Issue は起動しません`);
    people.set(key, read.slots);
  });
  const fallback: PortSlot[] = [];
  const first = routinePort({ url: vars.defaultUrl, token: vars.defaultToken });
  if (first !== null) fallback.push({ index: 0, port: first });
  const extra = (vars.defaultList ?? "").trim();
  if (extra !== "") {
    const read = parseList(extra, DEFAULT_PORTS_NAME, limit, 1);
    problems.push(...read.problems);
    fallback.push(...read.slots);
  }
  return { book: { people, fallback }, problems };
}

/**
 * 回の持ち主が試す口の名前の並び（試す順）。登録のある人はその人の口だけ（既定の口には移らない。使える口が無ければ空）、
 * 無い人（持ち主が分からないときも）は既定の口の並び。空なら、起動せずに人の番にする
 */
export function candidatePorts(owner: string | null, book: PortBook): string[] {
  const key = owner === null ? null : loginKey(owner);
  const own = key === null ? undefined : book.people.get(key);
  if (own !== undefined) return own.map(({ index }) => formatPort({ owner: key, index }));
  return book.fallback.map(({ index }) => formatPort({ owner: null, index }));
}

/** 口の名前から、起動の URL とトークンを引く（無ければ null） */
export function portOf(port: string, book: PortBook): RoutinePort | null {
  const ref = parsePort(port);
  if (ref === null) return null;
  const list = ref.owner === null ? book.fallback : book.people.get(ref.owner);
  return list?.find((slot) => slot.index === ref.index)?.port ?? null;
}

/**
 * 次に呼ぶ口。go: その口を呼ぶ・wait: どの口も起動の上限（429）で待っている（until にいちばん早く空く）・
 * none: どの口も使えない（やり直しても無駄な答え・続く 5xx で使い切った。人の番にする）
 */
export type PortPick =
  | { kind: "go"; port: string }
  | { kind: "wait"; until: number }
  | { kind: "none" };

/**
 * 試す順に見て、使い切っていない（spent に無い）・上限で待っていない（limited に無い）最初の口を選ぶ。
 * limited は、口の名前 → 待つ終わりの時刻（まだ過ぎていないものだけ）
 */
export function pickPort(
  candidates: readonly string[],
  spent: ReadonlySet<string>,
  limited: ReadonlyMap<string, number>,
): PortPick {
  let until: number | null = null;
  for (const port of candidates) {
    if (spent.has(port)) continue;
    const t = limited.get(port);
    if (t === undefined) return { kind: "go", port };
    until = until === null ? t : Math.min(until, t);
  }
  return until === null ? { kind: "none" } : { kind: "wait", until };
}

/**
 * 口が失敗を返した後、その口をこの依頼で使い切ったか。やり直しても無駄な答え（401・403・404 など）か、
 * 5xx・通信の失敗が、その口で MAX_FIRE_FAILURES 回続いたら使い切り（次の口に移る）
 */
export function portSpent(retryable: boolean, portFailures: number): boolean {
  return !retryable || portFailures >= MAX_FIRE_FAILURES;
}

/** 起動できなかった結果（受け手が渡す）の分け方 */
export type FireFailure =
  | { kind: "rate-limited"; delaySeconds: number }
  | { kind: "error"; retryable: boolean };

/**
 * 起動できなかった依頼を、いつやり直すか。null: やり直さない（どの口も使い切った。人の番にする）。
 * pick: 結果を受けた後に選んだ次の口（口を知らない結果なら null。そのときは今までどおり、429 は Retry-After・失敗は間を空ける）。
 * 同じ口でやり直すなら失敗の数で間を空け、別の口に移るならすぐ、どの口も待っていればいちばん早く空く時刻まで待つ
 */
export function fireRetryDelay(
  result: FireFailure,
  pick: PortPick | null,
  port: string | null,
  portFailures: number,
  now: number,
): number | null {
  if (pick === null) {
    if (result.kind === "rate-limited") return result.delaySeconds;
    return portSpent(result.retryable, portFailures) ? null : backoffSeconds(portFailures);
  }
  if (pick.kind === "none") return null;
  if (pick.kind === "wait") return Math.max(1, Math.ceil((pick.until - now) / 1000));
  return pick.port === port ? backoffSeconds(portFailures) : 0;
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
