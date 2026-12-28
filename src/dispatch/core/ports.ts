import * as v from "valibot";

import { byCodeUnit } from "../../flow/core/order.ts";
import { login, loginKey } from "../../flow/core/person.ts";
import { WIP_LIMIT } from "../../flow/core/rules.ts";
import { decimalInt, envValue } from "../../flow/core/schema.ts";
import type { Job, RefineLane } from "../../flow/core/types.ts";
/**
 * 人ごとの起動の口と、人ごとの枠の設定（docs/design/routines.md）。
 *
 * 口の並びの順が、試す順。人の口がどれも使えなくても、既定の口には移らない（ほかの人のアカウントで起動しない）。
 * どの口も無ければ、起動せずに人の番にする。
 * 口の 1 組ごとの任意の `account` は、使用量の上限で休んだアカウントの口を飛ばすのに使う（core/account-rest.ts）。
 * 口の 1 組ごとの任意の `repository`（owner/name）は、その口を使うリポジトリ。Routine はリポジトリを付けた環境で動くので、
 * 1 つの Worker が複数のリポジトリを受けるときは、リポジトリごとに口を分ける。書いていない口は、環境変数のリポジトリだけで使う。
 *
 * core は環境変数を読まない。Worker（src/dispatch/ports.ts）が文字列を渡し、できた値をオーケストレーターと起動の受け手に渡す。
 */
import { backoffSeconds, MAX_FIRE_FAILURES } from "./dispatch.ts";
import {
  accountSchema,
  kindChain,
  PORT_KINDS,
  type PortKind,
  type PortSet,
  type PortSlot,
  type RoutinePort,
  routinePort,
  unusable,
} from "./port-shapes.ts";
import type { SlotKind } from "./slot.ts";
import { storedPeople, type StoredPorts } from "./stored-ports.ts";

export type { PortKind } from "./port-shapes.ts";
export { STORED_PORTS, type StoredPort, type StoredPorts } from "./stored-ports.ts";

/**
 * small: 「小さい Issue の実装」の口を使える Issue（flow/core/triage.ts の isSmall）。直しには使わない（軽いモデルで落ちた所を、
 * 同じモデルに直させ続けない）。レビューの起こし直しと、直しが続いた PR の見直しは、実装の口で動かす
 */
export function portKindOf(job: Job, small = false): PortKind {
  if (job === "refine" || job === "fix") return job;
  return job === "implement" && small ? "implement-small" : "implement";
}

/**
 * people の鍵はログイン名を小文字にしたもの。値はあるのに使える口が無い人は、空の並び。
 * fallback は登録の無い人が使う
 */
export type PortBook = {
  people: ReadonlyMap<string, PortSet>;
  fallback: PortSet;
};

export const PORTS_PREFIX = "ROUTINE_FIRE_PORTS_";
export const DEFAULT_PORTS_NAME = `${PORTS_PREFIX}DEFAULT`;

/** FIRE_PORTS_PER_OWNER の既定 */
const DEFAULT_PORTS_PER_OWNER = 3;

/** owner: 小文字のログイン名（既定の口は null）・kind: 種類を分けない並びの口は null・index: 0 から */
export type PortRef = { owner: string | null; kind: PortKind | null; index: number };

export const DEFAULT_PORT = "default";

/**
 * 口の名前（D1 の routine_fire_attempts.port に残すので、URL とトークンは入れない）。
 * 例 `default`・`default#3`・`login:dev-a#2`・`login:dev-a/refine`・`login:dev-a/refine#2`
 */
export function formatPort(ref: PortRef): string {
  const base = ref.owner === null ? DEFAULT_PORT : `login:${loginKey(ref.owner)}`;
  const kind = ref.kind === null ? "" : `/${ref.kind}`;
  return ref.index === 0 ? `${base}${kind}` : `${base}${kind}#${ref.index + 1}`;
}

/** formatPort の逆。形の合わない名前は null */
export function parsePort(name: string): PortRef | null {
  const m =
    /^(?:default|login:([^#/]+))(?:\/(refine|implement-small|implement|fix))?(?:#([2-9]|[1-9]\d))?$/u.exec(
      name,
    );
  if (!m) return null;
  return {
    owner: m[1] ?? null,
    kind: (m[2] as PortKind | undefined) ?? null,
    index: m[3] === undefined ? 0 : Number(m[3]) - 1,
  };
}

/** `dev-a` → `ROUTINE_FIRE_PORTS_DEV_A` */
export const portsVarName = (name: string): string =>
  `${PORTS_PREFIX}${name.toUpperCase().replaceAll("-", "_")}`;

/** `DEV_A` → `dev-a`。GitHub のログイン名に `_` は使えないので、`-` と `_` の入れ替えで重ならない */
export function loginOfVarSuffix(suffix: string): string | null {
  if (!/^[A-Z0-9_]+$/u.test(suffix)) return null;
  const who = login(suffix.toLowerCase().replaceAll("_", "-"));
  return who === null ? null : loginKey(who);
}

const REPOSITORY_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;

/** 形の合わない口（object でない値）は、書いていないものとして読む（口の形の誤りとして数える） */
const repositorySchema = v.union([
  v.looseObject({
    repository: v.optional(v.pipe(v.string(), v.regex(REPOSITORY_NAME))),
  }),
  v.pipe(
    v.unknown(),
    v.check((x) => typeof x !== "object" || x === null),
    v.transform(() => ({ repository: undefined })),
  ),
]);

/**
 * 帳面を作る相手のリポジトリ。registry: 台帳のリポジトリ（リポジトリの名前のオーケストレーター）か。
 * 環境変数のリポジトリは、`repository` を書いていない口と、自分の名前を書いた口を使う
 */
type PortScope = { repository?: string | undefined; registry?: boolean | undefined };

/** 形の合わない名前は null（どのリポジトリでも使わない） */
function usedHere(x: unknown, scope: PortScope): boolean | null {
  const result = v.safeParse(repositorySchema, x);
  if (!result.success) return null;
  const { repository } = result.output;
  if (repository === undefined) return scope.registry !== true;
  return repository.toLowerCase() === (scope.repository ?? "").trim().toLowerCase();
}

type Reading = { what: string; limit: number; scope: PortScope };

/** 形の合わない名前は null（「名前無し」として扱い、設定の誤りにする） */
function accountOf(x: unknown): string | null | undefined {
  const result = v.safeParse(accountSchema, x);
  return result.success ? result.output.account : null;
}

/**
 * 上限（limit）は、このリポジトリで使う口の中の順で切る（形の合わない口も 1 つに数える。ほかのリポジトリの口は数えない）。
 * offset: items の 1 番めの、並びの中の位置（既定の控えは ROUTINE_FIRE_URL の後なので 1）。
 * elsewhere: ほかのリポジトリの口があった（使える口が無くても、設定の誤りとは限らない）。
 * problems の理由は what（ログイン名を入れない）と何番めかだけ（URL・トークン・リポジトリの名前は入れない）
 */
function parseItems(
  items: readonly unknown[],
  offset: number,
  { what, limit, scope }: Reading,
): { slots: PortSlot[]; problems: string[]; elsewhere: boolean } {
  if (items.length === 0) {
    return { slots: [], problems: [`${what}に口がありません`], elsewhere: false };
  }
  const slots: PortSlot[] = [];
  const problems: string[] = [];
  // 台帳のリポジトリは ROUTINE_FIRE_URL を使わないので、その分を上限に数えない
  let rank = scope.registry === true ? 0 : offset;
  let elsewhere = false;
  items.forEach((item, i) => {
    const label = `${what}の ${i + 1} 番めの口`;
    const here = usedHere(item, scope);
    if (here === null) problems.push(`${label}のリポジトリの名前の形が合いません`);
    elsewhere ||= here === false;
    if (here !== true) return;
    rank += 1;
    const read = slotAt(item, offset + i, label, rank > limit ? limit : null);
    problems.push(...read.problems);
    if (read.slot !== null) slots.push(read.slot);
  });
  return { slots, problems, elsewhere };
}

/** over: 上限を超えた口なら、その上限 */
function slotAt(
  item: unknown,
  index: number,
  label: string,
  over: number | null,
): { slot: PortSlot | null; problems: string[] } {
  if (over !== null) {
    return { slot: null, problems: [`${label}は、上限（${over}）を超えるので使いません`] };
  }
  const port = routinePort(item);
  if (port === null) return { slot: null, problems: [`${label}の形が合いません`] };
  const account = accountOf(item);
  if (typeof account === "string") return { slot: { index, port, account }, problems: [] };
  // 名前そのものは記録に出さない。口は使い、アカウントの段では数えない
  const problems = account === null ? [`${label}の、Claude のアカウントの形が合いません`] : [];
  return { slot: { index, port }, problems };
}

/** 種類の名前だけを鍵に持つ、空でない object（ほかの鍵があれば、種類を分けない 1 組として読む） */
const kindFormSchema = v.pipe(
  v.unknown(),
  v.check((x) => !Array.isArray(x)),
  v.strictObject({
    refine: v.optional(v.unknown()),
    implement: v.optional(v.unknown()),
    "implement-small": v.optional(v.unknown()),
    fix: v.optional(v.unknown()),
  } satisfies Record<PortKind, unknown>),
  v.check((x) => Object.keys(x).length > 0),
);

/**
 * 口の値の形は 3 つ:
 * - 並び `[{ "url": "https://…/fire", "token": "…" }, …]`・1 組だけ `{ "url": …, "token": … }`: 種類を分けない（shared）
 * - 種類ごとの並び `{ "refine": [...], "implement": [...] }`（片方だけでもよい。各種類も 1 組だけで書ける）
 * 上限は並びごと（種類ごと）に数える。sharedOffset: 種類を分けない並びの 1 番めの位置（既定の控えは 1）。
 * JSON として読めなければ、種類を分けない空の並び（使える口が無い）にする
 */
function parseValue(
  raw: string,
  sharedOffset: number,
  reading: Reading,
): { set: PortSet; problems: string[]; elsewhere: boolean } {
  const { what } = reading;
  const json = v.safeParse(v.pipe(v.string(), v.parseJson()), raw);
  if (!json.success) {
    return {
      set: { shared: [], kinds: {} },
      problems: [`${what}が JSON として読めません`],
      elsewhere: false,
    };
  }
  const parsed: unknown = json.output;
  const form = v.safeParse(kindFormSchema, parsed);
  if (!form.success) {
    const items = Array.isArray(parsed) ? parsed : [parsed];
    const read = parseItems(items, sharedOffset, reading);
    return {
      set: { shared: read.slots, kinds: {} },
      problems: read.problems,
      elsewhere: read.elsewhere,
    };
  }
  const kinds: Partial<Record<PortKind, readonly PortSlot[]>> = {};
  const problems: string[] = [];
  let elsewhere = false;
  for (const kind of PORT_KINDS) {
    const value = form.output[kind];
    if (value === undefined) continue;
    const items = Array.isArray(value) ? value : [value];
    const read = parseItems(items, 0, { ...reading, what: `${what}の ${kind} ` });
    problems.push(...read.problems);
    elsewhere ||= read.elsewhere;
    kinds[kind] = read.slots;
  }
  return { set: { shared: null, kinds }, problems, elsewhere };
}

/** その仕事で試す口を、試す順に。kind: 口の名前に付ける種類（種類を分けない並びの口なら null） */
const slotsFor = (set: PortSet, first: PortKind): { kind: PortKind | null; slot: PortSlot }[] => [
  ...kindChain(first).flatMap((kind) => (set.kinds[kind] ?? []).map((slot) => ({ kind, slot }))),
  ...(set.shared ?? []).map((slot) => ({ kind: null, slot })),
];

/**
 * 起動の口の設定（環境変数の文字列）。people: `ROUTINE_FIRE_PORTS_` で始まる値（DEFAULT を除く）の名前の後ろと中身・
 * defaultUrl・defaultToken: ROUTINE_FIRE_URL・ROUTINE_FIRE_TOKEN・defaultList: ROUTINE_FIRE_PORTS_DEFAULT・
 * perOwner: FIRE_PORTS_PER_OWNER・legacy: 古い ROUTINE_FIRE_PORTS が置かれているか（読まない）
 */
export type PortVars = {
  people: readonly (readonly [suffix: string, raw: string])[];
  defaultUrl?: string | undefined;
  defaultToken?: string | undefined;
  defaultList?: string | undefined;
  perOwner?: string | undefined;
  legacy?: boolean;
  scope?: PortScope;
  /** D1 に登録した口（人ごと）。登録のある人は、環境の値の口でなく、こちらを使う */
  stored?: readonly StoredPorts[];
};

function envPeople(
  raws: readonly (readonly [string, string])[],
  rule: { limit: number; scope: PortScope },
  people: Map<string, PortSet>,
  problems: string[],
): void {
  const sorted = raws.toSorted(([a], [b]) => byCodeUnit(a, b));
  sorted.forEach(([suffix, raw], i) => {
    const what = `人ごとの口の値の ${i + 1} 人め（名前の順）`;
    const key = loginOfVarSuffix(suffix);
    if (key === null) {
      problems.push(`${what}の名前の形が合いません`);
      return;
    }
    const read = parseValue(raw.trim(), 0, { what, ...rule });
    problems.push(...read.problems);
    // ほかのリポジトリの口を書いた人: このリポジトリで口が無いのは、設定の誤りとは限らない
    if (!read.elsewhere) problems.push(...unusable(read.set, what));
    people.set(key, read.set);
  });
}

function fallbackSet(
  vars: PortVars,
  rule: { limit: number; scope: PortScope },
  problems: string[],
): PortSet {
  const shared: PortSlot[] = [];
  const first = routinePort({ url: vars.defaultUrl, token: vars.defaultToken });
  if (first !== null && rule.scope.registry !== true) shared.push({ index: 0, port: first });
  let kinds: PortSet["kinds"] = {};
  const extra = (vars.defaultList ?? "").trim();
  if (extra !== "") {
    const read = parseValue(extra, 1, { what: DEFAULT_PORTS_NAME, ...rule });
    problems.push(...read.problems);
    shared.push(...(read.set.shared ?? []));
    kinds = read.set.kinds;
  }
  return { shared, kinds };
}

/**
 * problems にはログイン名・URL・トークンを入れない（人は、名前の順で何人めか）。
 * 人の値が壊れていても、ほかの人には響かない。その人は空の並びにし、起動せずに人の番にする（既定の口はほかの人の
 * アカウントなので、本人が登録したつもりの Issue をそこで起動しない）。種類ごとに書いた人の、書いていない種類の仕事も同じ。
 * 既定の口: ROUTINE_FIRE_URL・ROUTINE_FIRE_TOKEN は種類を分けない並びの 1 つめ。ROUTINE_FIRE_PORTS_DEFAULT が並びなら、その後ろに足す。
 * 種類ごとの並びなら、書いた種類の仕事はその並びの後に、書いていない種類の仕事は初めから、ROUTINE_FIRE_URL を使う。
 * 台帳のリポジトリの帳面では、ROUTINE_FIRE_URL も使わない（`repository` を書いていない口と同じ）。そのリポジトリの口を
 * 書いていない人は、空の並びになる（既定の口には移らない）
 */
export function parsePortBook(vars: PortVars): { book: PortBook; problems: string[] } {
  const problems: string[] = [];
  const perOwner = envValue(decimalInt(1, 99), vars.perOwner);
  if (perOwner === null) {
    problems.push(
      `FIRE_PORTS_PER_OWNER が合いません。既定（${DEFAULT_PORTS_PER_OWNER}）を使います`,
    );
  }
  const limit = perOwner ?? DEFAULT_PORTS_PER_OWNER;
  const scope = vars.scope ?? {};
  if (vars.legacy) {
    problems.push(
      "ROUTINE_FIRE_PORTS は読みません（人ごとの ROUTINE_FIRE_PORTS_<ログイン名> に分けてください）",
    );
  }
  const people = new Map<string, PortSet>();
  envPeople(vars.people, { limit, scope }, people, problems);
  // D1 に登録のある人は、環境の値の口でなく、登録した口を使う
  const stored = storedPeople(vars.stored ?? [], limit);
  problems.push(...stored.problems);
  for (const [key, set] of stored.people) people.set(key, set);
  const fallback = fallbackSet(vars, { limit, scope }, problems);
  return { book: { people, fallback }, problems };
}

/**
 * 登録のある人はその人の口だけ（既定の口には移らない。使える口が無い・その種類を書いていなければ空）、
 * 無い人（持ち主が分からないときも）は既定の口。空なら、起動せずに人の番にする
 */
export function candidatePorts(
  owner: string | null,
  job: Job,
  book: PortBook,
  small = false,
): string[] {
  const key = owner === null ? null : loginKey(owner);
  const own = key === null ? undefined : book.people.get(key);
  const set = own ?? book.fallback;
  const who = own === undefined ? null : key;
  return slotsFor(set, portKindOf(job, small)).map(({ kind, slot }) =>
    formatPort({ owner: who, kind, index: slot.index }),
  );
}

/** 試す口の並びの中で、口の種類が何番めか（0 が、いちばん先に試す種類） */
export function portStep(port: string, candidates: readonly string[]): number {
  const kindOf = (name: string) => parsePort(name)?.kind ?? null;
  return [...new Set(candidates.map(kindOf))].indexOf(kindOf(port));
}

/** 口の名前 → アカウントの名前。アカウントの名前の無い口は入れない */
export type PortAccounts = ReadonlyMap<string, string>;

/** 口の名前は candidatePorts と同じ形（formatPort） */
export function portAccounts(book: PortBook): PortAccounts {
  const accounts = new Map<string, string>();
  const add = (owner: string | null, set: PortSet) => {
    const lists: [PortKind | null, readonly PortSlot[] | null | undefined][] = [
      [null, set.shared],
      ...PORT_KINDS.map((k): [PortKind, readonly PortSlot[] | undefined] => [k, set.kinds[k]]),
    ];
    for (const [kind, slots] of lists) {
      for (const slot of slots ?? []) {
        if (slot.account !== undefined)
          accounts.set(formatPort({ owner, kind, index: slot.index }), slot.account);
      }
    }
  };
  for (const [owner, set] of book.people) add(owner, set);
  add(null, book.fallback);
  return accounts;
}

/**
 * owner: 小文字のログイン名（既定の口は null。account_rests の owner と同じ形）。
 * 仕事の種類ごとに試す並びの口を、重ねずに集める。account を書いていない口は null として入れる（その口は休みにならない）。
 * 登録の無い持ち主は空
 */
export function ownerAccounts(owner: string | null, book: PortBook): (string | null)[] {
  const set = owner === null ? book.fallback : book.people.get(owner);
  if (set === undefined) return [];
  const seen = new Set<string>();
  const accounts: (string | null)[] = [];
  for (const kind of PORT_KINDS) {
    for (const { kind: listKind, slot } of slotsFor(set, kind)) {
      const name = formatPort({ owner, kind: listKind, index: slot.index });
      if (seen.has(name)) continue;
      seen.add(name);
      accounts.push(slot.account ?? null);
    }
  }
  return accounts;
}

function slotOf(port: string, book: PortBook): PortSlot | null {
  const ref = parsePort(port);
  if (ref === null) return null;
  const set = ref.owner === null ? book.fallback : book.people.get(ref.owner);
  if (set === undefined) return null;
  const list = ref.kind === null ? set.shared : set.kinds[ref.kind];
  return list?.find((slot) => slot.index === ref.index) ?? null;
}

export function portOf(port: string, book: PortBook): RoutinePort | null {
  return slotOf(port, book)?.port ?? null;
}

/**
 * owner: 小文字のログイン名（既定の口は null）。
 * アカウントの休みは、この 2 つの組ごとに持つ（ほかの人の同じ名前のアカウントとは混ぜない）
 */
export type PortAccount = { owner: string | null; account: string };

/** account を書いていない口・帳面に無い口は null */
export function portAccount(port: string, book: PortBook): PortAccount | null {
  const ref = parsePort(port);
  const account = slotOf(port, book)?.account;
  if (ref === null || account === undefined) return null;
  return { owner: ref.owner, account };
}

/** until を過ぎたら、そのアカウントの口を試す */
export type AccountRest = PortAccount & { until: number };

/**
 * 試す口のうち、休みのアカウントの口 → 休みの終わりの時刻。休みの終わりを過ぎたアカウントの口・
 * account を書いていない口は入れない。pickPort の resting に渡す
 */
export function restingPorts(
  candidates: readonly string[],
  book: PortBook,
  rests: readonly AccountRest[],
  now: number,
): Map<string, number> {
  const resting = new Map<string, number>();
  for (const port of candidates) {
    const acc = portAccount(port, book);
    if (acc === null) continue;
    const rest = rests.find(
      (r) => r.owner === acc.owner && r.account === acc.account && r.until > now,
    );
    if (rest !== undefined) resting.set(port, rest.until);
  }
  return resting;
}

/**
 * wait: どの口も起動の上限（429）かアカウントの休みで待っている（until にいちばん早く空く）・
 * none: どの口も使えない（やり直しても無駄な答え・続く 5xx で使い切った。人の番にする）
 */
export type PortPick =
  | { kind: "go"; port: string }
  | { kind: "wait"; until: number }
  | { kind: "none" };

/**
 * limited・resting は、口の名前 → 待つ終わりの時刻（まだ過ぎていないものだけ）。
 * 休みが解ければ resting から外れるので、並びの先頭（1 つめのアカウント）の口に戻る
 */
export function pickPort(
  candidates: readonly string[],
  spent: ReadonlySet<string>,
  limited: ReadonlyMap<string, number>,
  resting: ReadonlyMap<string, number> = new Map(),
): PortPick {
  let until: number | null = null;
  for (const port of candidates) {
    if (spent.has(port)) continue;
    const a = limited.get(port);
    const b = resting.get(port);
    if (a === undefined && b === undefined) return { kind: "go", port };
    const t = Math.max(a ?? 0, b ?? 0);
    until = until === null ? t : Math.min(until, t);
  }
  return until === null ? { kind: "none" } : { kind: "wait", until };
}

/**
 * 使い切った口は、この依頼では使わず次の口に移る。やり直しても無駄な答え（401・403・404 など）か、
 * 5xx・通信の失敗が、その口で MAX_FIRE_FAILURES 回続いたら使い切り
 */
export function portSpent(retryable: boolean, portFailures: number): boolean {
  return !retryable || portFailures >= MAX_FIRE_FAILURES;
}

export type FireFailure =
  | { kind: "rate-limited"; delaySeconds: number }
  | { kind: "error"; retryable: boolean };

/**
 * null: やり直さない（どの口も使い切った。人の番にする）。
 * pick: 結果を受けた後に選んだ次の口（口を知らない結果なら null。そのときは 429 は Retry-After・失敗は間を空ける）。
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
 * perOwner: 人ごとの作業中（AI の番と、Approve 待ちでない外の番）の上限・total: null は上限無し・
 * refinePerOwner: あれば、perOwner は実装の枠（実装・直し・見直しと、レビューと CI を待つ PR）の上限になり、
 * リファインメントの 2 つの列と分けて数える。無ければ 1 つの枠
 */
export type Limits = {
  perOwner: number;
  total: number | null;
  refinePerOwner?: RefineLimits;
  people?: PeopleLimits;
};

/** 小文字のログイン名ごとの、人が自分で選んだ数。選んでいない種類は、リポジトリの数 */
export type PeopleLimits = Readonly<Record<string, Readonly<Partial<Record<SlotKind, number>>>>>;

export type RefineLimits = Readonly<Record<RefineLane, number>>;

export const DEFAULT_LIMITS: Limits = { perOwner: WIP_LIMIT, total: null };

export const DEFAULT_REFINE_LIMITS: RefineLimits = { priority: 1, scope: 2 };

export const REFINE_LIMIT_VARS = {
  priority: "WIP_LIMIT_REFINE_PRIORITY_PER_OWNER",
  scope: "WIP_LIMIT_REFINE_SCOPE_PER_OWNER",
} as const satisfies Record<RefineLane, string>;

/** 本体の Worker が、環境に置いた値を管理画面に伝える名前（src/dispatch/stored-ports.ts） */
export const LIMIT_VARS = [
  "WIP_LIMIT_PER_OWNER",
  ...Object.values(REFINE_LIMIT_VARS),
  "WIP_LIMIT_TOTAL",
] as const;

/** どれも秘密でない。空・無しなら既定 */
export type LimitVars = {
  WIP_LIMIT_PER_OWNER?: string | undefined;
  WIP_LIMIT_TOTAL?: string | undefined;
};

const countSchema = decimalInt(1, 9999);

const count = (raw: string | undefined): number | null | undefined => envValue(countSchema, raw);

/** 1 から 9999 の整数だけ。合わない値は使わず既定にする */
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

export function parseRefineLimits(vars: Readonly<Record<RefineLane, string | undefined>>): {
  limits: RefineLimits;
  problems: string[];
} {
  const problems: string[] = [];
  const pick = (lane: RefineLane): number => {
    const n = count(vars[lane]);
    if (n === null) problems.push(`${REFINE_LIMIT_VARS[lane]} が合いません`);
    return n ?? DEFAULT_REFINE_LIMITS[lane];
  };
  return { limits: { priority: pick("priority"), scope: pick("scope") }, problems };
}

/**
 * 上限（429）で起動を待たせたときの、待たせた口（`GET /state` の fireWait.port）。
 * 使い切っていない口が 2 つ以上（どれも待っていて、いちばん早く空く時刻まで待たせた）・1 つも無い（口を知らない結果）なら null
 */
export function fireWaitPort(
  candidates: readonly string[],
  spent: ReadonlySet<string>,
): string | null {
  const left = candidates.filter((port) => !spent.has(port));
  return left.length === 1 ? (left[0] ?? null) : null;
}

/** `GET /state` の fireWait。until: 受け直す時刻 */
export type FireWait = { until: number; port: string | null };

/** leaseUntil は起動中の借り（FIRE_LEASE_MS）にも使うので、上限の印（rateLimited）が無ければ待ちとして読まない */
export function fireWaitOf(
  row: { rateLimited: boolean; leaseUntil: number | null; port: string | null },
  now: number,
): FireWait | null {
  if (!row.rateLimited || row.leaseUntil === null || row.leaseUntil <= now) return null;
  return { until: row.leaseUntil, port: row.port };
}

/** `GET /state` の ports */
export type LimitedPortView = { port: string; limitedUntil: number };
