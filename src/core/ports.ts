/**
 * 人ごとの起動の口と、人ごとの枠の設定（Issue #125・#128・#129。親の Issue #120 の A2・A3。docs/routines.md）。
 *
 * 起動の口: 人ごとの秘密の値 `ROUTINE_FIRE_PORTS_<ログイン名>`（ログイン名は大文字にし、`-` を `_` に替える）が、その人の口の並び
 * （JSON。Routine の起動の URL とトークン）を持つ。並びの順が、試す順。1 人に FIRE_PORTS_PER_OWNER（既定 3）まで。
 * 登録の無い人は、既定の口の並び（ROUTINE_FIRE_URL・ROUTINE_FIRE_TOKEN を 1 つめに、ROUTINE_FIRE_PORTS_DEFAULT を後ろに）で起動する。
 * 人の口がどれも使えなくても、既定の口には移らない（ほかの人のアカウントで起動しない）。どの口も無ければ、起動せずに人の番にする。
 * 口の並びは、種類（refine: リファインメント・implement: 実装・直し・レビューの起こし直し）ごとにも書ける（Issue #129）。
 * 口の 1 組ごとに、任意の `account`（設定で付ける短いアカウントの名前。Issue #306・#308）を書ける。使用量の上限で休んだアカウントの
 * 口を飛ばすのに使う（core/account-rest.ts）。
 * 枠: WIP_LIMIT_PER_OWNER（人ごとの作業中の上限。既定 3）・WIP_LIMIT_TOTAL（全体の作業中の上限。既定は無し）。
 *
 * core は環境変数を読まない。Worker（src/ports.ts）が文字列を渡し、できた値を指揮と起動の受け手に渡す。
 */
import { backoffSeconds, MAX_FIRE_FAILURES } from "./dispatch.ts";
import { login, loginKey } from "./person.ts";
import { WIP_LIMIT } from "./rules.ts";
import type { Job } from "./types.ts";

/** Routine の起動の口（URL とトークン）。トークンは秘密の値なので、記録に出さない */
export type RoutinePort = { url: string; token: string };

/**
 * 並びの中の 1 つの口。index: 値（JSON）の中の位置（0 から。既定の口の並びは ROUTINE_FIRE_URL が 0、控えの 1 番めが 1）。
 * 口の名前の番号（`#<index + 1>`）はこの位置から作るので、形の合わない口を飛ばしても、D1 の番号と JSON の中の位置がずれない。
 * account: 口のアカウントの名前（Issue #306・#308。書いていない・形が合わない口には無い）
 */
export type PortSlot = { index: number; port: RoutinePort; account?: string };

/**
 * 口のアカウントの名前（Issue #306）。設定で付ける短い名前（実物のアカウント名ではない）。英数字で始まる、英数字・`-`・`_` の 1 から 32 文字。
 * 同じ名前の口は、起動の回数をアカウントの段（FIRE_LIMIT_PER_ACCOUNT）で合わせて数える
 */
export const ACCOUNT_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;

/**
 * 口の種類（Issue #129）。refine: リファインメント（仕事 refine）・implement: 実装・直し・レビューの起こし直し
 * （直しとレビューの起こし直しは、実装と同じブランチと権限を使うので分けない）
 */
export type PortKind = "refine" | "implement";

export const PORT_KINDS: readonly PortKind[] = ["refine", "implement"];

/** 仕事の口の種類 */
export const portKindOf = (job: Job): PortKind => (job === "refine" ? "refine" : "implement");

/**
 * 1 人（または既定）の口の並びの組。shared: 種類を分けない並び（どの仕事にも使う。無ければ null）・
 * kinds: 種類ごとの並び（書いた種類だけ）。仕事の種類の並びがあればそれを、無ければ shared を使う。どちらも無ければ口は無い
 */
export type PortSet = {
  shared: readonly PortSlot[] | null;
  kinds: Partial<Record<PortKind, readonly PortSlot[]>>;
};

/**
 * 起動の口の帳面。people: 人ごとの口の並びの組（鍵はログイン名を小文字にしたもの。値はあるのに使える口が無い人は、空の並び）・
 * fallback: 既定の口の並びの組（登録の無い人が使う）
 */
export type PortBook = {
  people: ReadonlyMap<string, PortSet>;
  fallback: PortSet;
};

/** 人ごとの口の秘密の値の名前の頭 */
export const PORTS_PREFIX = "ROUTINE_FIRE_PORTS_";
/** 既定の口の控えの秘密の値の名前 */
export const DEFAULT_PORTS_NAME = `${PORTS_PREFIX}DEFAULT`;

/** 1 人の口の数の上限の既定（FIRE_PORTS_PER_OWNER） */
export const DEFAULT_PORTS_PER_OWNER = 3;

/**
 * 口の名前の材料。owner: 人の口なら小文字のログイン名・既定の口なら null。kind: 種類ごとの並びの口ならその種類
 * （種類を分けない並びは null）・index: 並びの何番め（0 から）
 */
export type PortRef = { owner: string | null; kind: PortKind | null; index: number };

/** 既定の口の並びの 1 つめを表す口の名前 */
export const DEFAULT_PORT = "default";

/**
 * 口の名前（D1 の routine_fire_attempts.port に残す。URL とトークンは入れない）。既定の口は `default`、人の口は
 * `login:<小文字のログイン名>`。種類ごとの並びの口は、後ろに `/<種類>` を付ける（Issue #129）。
 * 2 つめからは、後ろに `#<何番め>` を付ける（例 `login:dev-a#2`・`login:dev-a/refine`・`login:dev-a/refine#2`・`default#3`）
 */
export function formatPort(ref: PortRef): string {
  const base = ref.owner === null ? DEFAULT_PORT : `login:${loginKey(ref.owner)}`;
  const kind = ref.kind === null ? "" : `/${ref.kind}`;
  return ref.index === 0 ? `${base}${kind}` : `${base}${kind}#${ref.index + 1}`;
}

/** 口の名前を材料に戻す（formatPort の逆。形の合わない名前は null） */
export function parsePort(name: string): PortRef | null {
  const m = /^(?:default|login:([^#/]+))(?:\/(refine|implement))?(?:#([2-9]|[1-9][0-9]))?$/.exec(
    name,
  );
  if (!m) return null;
  return {
    owner: m[1] ?? null,
    kind: (m[2] as PortKind | undefined) ?? null,
    index: m[3] === undefined ? 0 : Number(m[3]) - 1,
  };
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

/** 1 組の値をオブジェクトとして読む（オブジェクトでなければ null） */
const entryOf = (v: unknown): Record<string, unknown> | null =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

/** 1 つの口の形（url は https・token は空でない）。合わなければ null */
function routinePort(v: unknown): RoutinePort | null {
  const entry = entryOf(v);
  const url = fireUrl(entry?.["url"]);
  const token = entry?.["token"];
  if (url === null || typeof token !== "string" || token.trim() === "") return null;
  return { url, token: token.trim() };
}

/**
 * 1 組の値の `account`（Issue #306）。無ければ undefined・形の合わない名前は null（「名前無し」として扱い、設定の誤りにする）
 */
function accountOf(v: unknown): string | null | undefined {
  const raw = entryOf(v)?.["account"];
  if (raw === undefined) return undefined;
  return typeof raw === "string" && ACCOUNT_NAME.test(raw) ? raw : null;
}

/**
 * 口の並び（items。JSON を読んだもの）を読む。上限（limit）は並びの中の位置で切る（形の合わない口も 1 つに数える）。
 * offset: 並びの中で、items の 1 番めの位置（既定の控えは ROUTINE_FIRE_URL の後なので 1）。
 * 形の合わない口・上限を超えた口は使わず、problems に理由を残す。
 * 理由は what（だれの値かを言う文。ログイン名を入れない）と何番めかだけ（URL・トークンは入れない）
 */
function parseItems(
  items: readonly unknown[],
  what: string,
  limit: number,
  offset: number,
): { slots: PortSlot[]; problems: string[] } {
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
    const account = accountOf(item);
    if (account === null) {
      // 名前そのものは記録に出さない。口は使い、アカウントの段では数えない
      problems.push(`${what}の ${i + 1} 番めの口のアカウントの名前の形が合いません`);
    }
    slots.push(typeof account === "string" ? { index, port, account } : { index, port });
  });
  return { slots, problems };
}

/** 種類ごとの並びの形（鍵が refine・implement だけの、空でないオブジェクト）か */
function isKindForm(v: unknown): v is Partial<Record<PortKind, unknown>> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const keys = Object.keys(v);
  return keys.length > 0 && keys.every((k) => (PORT_KINDS as readonly string[]).includes(k));
}

/**
 * 口の値を読む。形は 3 つ:
 * - 並び `[{ "url": "https://…/fire", "token": "…" }, …]`・1 組だけ `{ "url": …, "token": … }`: 種類を分けない（shared）
 * - 種類ごとの並び `{ "refine": [...], "implement": [...] }`（Issue #129。片方だけでもよい。各種類も 1 組だけで書ける）
 * 1 組ごとに、任意の `account`（アカウントの名前。Issue #306）を書ける。形の合わない名前は名前無しにし、problems に理由を残す。
 * 上限は並びごと（種類ごと）に数える。sharedOffset: 種類を分けない並びの 1 番めの位置（既定の控えは 1）。
 * JSON として読めなければ、種類を分けない空の並び（使える口が無い）にする
 */
function parseValue(
  raw: string,
  what: string,
  limit: number,
  sharedOffset: number,
): { set: PortSet; problems: string[] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { set: { shared: [], kinds: {} }, problems: [`${what}が JSON として読めません`] };
  }
  if (!isKindForm(parsed)) {
    const items = Array.isArray(parsed) ? parsed : [parsed];
    const read = parseItems(items, what, limit, sharedOffset);
    return { set: { shared: read.slots, kinds: {} }, problems: read.problems };
  }
  const kinds: Partial<Record<PortKind, readonly PortSlot[]>> = {};
  const problems: string[] = [];
  for (const kind of PORT_KINDS) {
    const value = parsed[kind];
    if (value === undefined) continue;
    const items = Array.isArray(value) ? value : [value];
    const read = parseItems(items, `${what}の ${kind} `, limit, 0);
    problems.push(...read.problems);
    kinds[kind] = read.slots;
  }
  return { set: { shared: null, kinds }, problems };
}

/** 口の並びの組から、その種類の仕事で試す並びと、口の名前に付ける種類（種類を分けない並びなら null）を引く */
function listFor(
  set: PortSet,
  kind: PortKind,
): { kind: PortKind | null; slots: readonly PortSlot[] } {
  const own = set.kinds[kind];
  if (own !== undefined) return { kind, slots: own };
  return { kind: null, slots: set.shared ?? [] };
}

/** 口の並びの組に、使える口が 1 つでもあるか */
const hasAny = (set: PortSet): boolean =>
  (set.shared?.length ?? 0) > 0 || PORT_KINDS.some((k) => (set.kinds[k]?.length ?? 0) > 0);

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
 * として空の並びにし、起動せずに人の番にする（既定の口はほかの人のアカウントなので、本人が登録したつもりの Issue をそこで起動しない）。
 * 種類ごとに書いた人の、書いていない種類の仕事も同じ（既定の口に落とさず、起動せずに人の番。Issue #129）。
 * 既定の口: ROUTINE_FIRE_URL・ROUTINE_FIRE_TOKEN は種類を分けない並びの 1 つめ。ROUTINE_FIRE_PORTS_DEFAULT が並びなら、その後ろに足す。
 * 種類ごとの並びなら、書いた種類の仕事はその並びを使い、書いていない種類の仕事は ROUTINE_FIRE_URL を使う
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
  const people = new Map<string, PortSet>();
  const sorted = [...vars.people].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  sorted.forEach(([suffix, raw], i) => {
    const what = `人ごとの口の値の ${i + 1} 人め（名前の順）`;
    const key = loginOfVarSuffix(suffix);
    if (key === null) {
      problems.push(`${what}の名前の形が合いません`);
      return;
    }
    const read = parseValue(raw.trim(), what, limit, 0);
    problems.push(...read.problems);
    if (!hasAny(read.set)) {
      problems.push(`${what}に使える口が無いので、その人の Issue は起動しません`);
    } else {
      for (const kind of PORT_KINDS) {
        if (read.set.kinds[kind]?.length === 0) {
          problems.push(
            `${what}の ${kind} に使える口が無いので、その人の ${kind} の仕事は起動しません`,
          );
        }
      }
    }
    people.set(key, read.set);
  });
  const shared: PortSlot[] = [];
  const first = routinePort({ url: vars.defaultUrl, token: vars.defaultToken });
  if (first !== null) shared.push({ index: 0, port: first });
  let kinds: PortSet["kinds"] = {};
  const extra = (vars.defaultList ?? "").trim();
  if (extra !== "") {
    const read = parseValue(extra, DEFAULT_PORTS_NAME, limit, 1);
    problems.push(...read.problems);
    shared.push(...(read.set.shared ?? []));
    kinds = read.set.kinds;
  }
  return { book: { people, fallback: { shared, kinds } }, problems };
}

/**
 * 回の持ち主が、その仕事で試す口の名前の並び（試す順）。仕事の種類（portKindOf）の並びがあればそれを、無ければ種類を分けない並びを使う。
 * 登録のある人はその人の口だけ（既定の口には移らない。使える口が無い・その種類を書いていなければ空）、
 * 無い人（持ち主が分からないときも）は既定の口。空なら、起動せずに人の番にする
 */
export function candidatePorts(owner: string | null, job: Job, book: PortBook): string[] {
  const key = owner === null ? null : loginKey(owner);
  const own = key === null ? undefined : book.people.get(key);
  const set = own ?? book.fallback;
  const who = own === undefined ? null : key;
  const { kind, slots } = listFor(set, portKindOf(job));
  return slots.map(({ index }) => formatPort({ owner: who, kind, index }));
}

/** 口の名前 → アカウントの名前の引き（Issue #306）。アカウントの名前の無い口は入れない */
export type PortAccounts = ReadonlyMap<string, string>;

/**
 * 口の帳面から、口の名前 → アカウントの名前の引きを作る（人の口も既定の口も。種類ごとの並びの口も）。
 * 口の名前は candidatePorts と同じ形（formatPort）
 */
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
 * 持ち主の口の帳面にあるアカウント（Issue #326）。owner: 小文字のログイン名（既定の口は null。account_rests の owner と同じ形）。
 * 仕事の種類ごとに試す並び（種類の並びがあればそれ、無ければ種類を分けない並び）の口を集める（重ねない）。
 * account を書いていない口は null として入れる（その口は休みにならない）。登録の無い持ち主は空
 */
export function ownerAccounts(owner: string | null, book: PortBook): (string | null)[] {
  const set = owner === null ? book.fallback : book.people.get(owner);
  if (set === undefined) return [];
  const seen = new Set<string>();
  const accounts: (string | null)[] = [];
  for (const kind of PORT_KINDS) {
    const { kind: listKind, slots } = listFor(set, kind);
    for (const slot of slots) {
      const name = formatPort({ owner, kind: listKind, index: slot.index });
      if (seen.has(name)) continue;
      seen.add(name);
      accounts.push(slot.account ?? null);
    }
  }
  return accounts;
}

/** 口の名前から、帳面の中の口を引く（無ければ null） */
function slotOf(port: string, book: PortBook): PortSlot | null {
  const ref = parsePort(port);
  if (ref === null) return null;
  const set = ref.owner === null ? book.fallback : book.people.get(ref.owner);
  const list = set === undefined ? undefined : ref.kind === null ? set.shared : set.kinds[ref.kind];
  return list?.find((slot) => slot.index === ref.index) ?? null;
}

/** 口の名前から、起動の URL とトークンを引く（無ければ null） */
export function portOf(port: string, book: PortBook): RoutinePort | null {
  return slotOf(port, book)?.port ?? null;
}

/**
 * 口のアカウント（Issue #308）。owner: 口の持ち主（小文字のログイン名。既定の口は null）・account: アカウントの名前。
 * アカウントの休みは、この 2 つの組ごとに持つ（ほかの人の同じ名前のアカウントとは混ぜない）
 */
export type PortAccount = { owner: string | null; account: string };

/** 口の名前から、その口のアカウントを引く（account を書いていない口・帳面に無い口は null） */
export function portAccount(port: string, book: PortBook): PortAccount | null {
  const ref = parsePort(port);
  const account = slotOf(port, book)?.account;
  if (ref === null || account === undefined) return null;
  return { owner: ref.owner, account };
}

/** アカウントの休み（Issue #308）。until: 休みの終わりの時刻（過ぎたら、そのアカウントの口を試す） */
export type AccountRest = PortAccount & { until: number };

/**
 * 試す口のうち、休みのアカウントの口と、休みの終わりの時刻（口の名前 → 時刻。Issue #308）。休みの終わりを過ぎた
 * アカウントの口・account を書いていない口は入れない（今の動き）。pickPort の resting に渡す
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
 * 次に呼ぶ口。go: その口を呼ぶ・wait: どの口も起動の上限（429）かアカウントの休み（Issue #308）で待っている
 * （until にいちばん早く空く）・
 * none: どの口も使えない（やり直しても無駄な答え・続く 5xx で使い切った。人の番にする）
 */
export type PortPick =
  | { kind: "go"; port: string }
  | { kind: "wait"; until: number }
  | { kind: "none" };

/**
 * 試す順に見て、使い切っていない（spent に無い）・上限で待っていない（limited に無い）・休みのアカウントの口でない
 * （resting に無い。Issue #308）最初の口を選ぶ。limited・resting は、口の名前 → 待つ終わりの時刻（まだ過ぎていないものだけ）。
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
 * 枠の設定。perOwner: 人ごとの作業中（AI の番と、Approve 待ちでない外の番）の上限・total: 全体の作業中の上限（null は上限無し）・
 * refinePerOwner: 人ごとのリファインメントの枠の上限（Issue #204）。あれば、perOwner は実装の枠（実装・直し・見直しと、
 * レビューと CI を待つ PR）の上限になり、2 つの種類を分けて数える。無ければ 1 つの枠（前の決まりの数え方）
 */
export type Limits = { perOwner: number; total: number | null; refinePerOwner?: number };

export const DEFAULT_LIMITS: Limits = { perOwner: WIP_LIMIT, total: null };

/** リファインメントの枠の人ごとの上限の既定（WIP_LIMIT_REFINE_PER_OWNER。Issue #204） */
export const DEFAULT_REFINE_LIMIT = 3;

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

/** リファインメントの枠の設定を読む（1 から 9999 の整数だけ。合わない値は既定にし、problems に理由を残す） */
export function parseRefineLimit(raw: string | undefined): { limit: number; problems: string[] } {
  const v = count(raw);
  if (v === null)
    return { limit: DEFAULT_REFINE_LIMIT, problems: ["WIP_LIMIT_REFINE_PER_OWNER が合いません"] };
  return { limit: v ?? DEFAULT_REFINE_LIMIT, problems: [] };
}

/**
 * 上限（429）で起動を待たせたとき、待たせた口（Issue #201。`GET /state` の fireWait.port）。
 * 試す順の口のうち、この依頼で使い切っていない口が 1 つだけならその口の名前。2 つ以上（どれも待っていて、
 * いちばん早く空く時刻まで待たせた）・1 つも無い（口を知らない結果）なら null
 */
export function fireWaitPort(
  candidates: readonly string[],
  spent: ReadonlySet<string>,
): string | null {
  const left = candidates.filter((port) => !spent.has(port));
  return left.length === 1 ? (left[0] ?? null) : null;
}

/** 上限で起動を待っている依頼（`GET /state` の fireWait。Issue #201）。until: 受け直す時刻・port: 待たせた口（決まらなければ null） */
export type FireWait = { until: number; port: string | null };

/**
 * 起動の依頼の行から、上限で待っているかを読む。上限の印（rateLimited）が立ち、借りの終わり（leaseUntil）が今より後のときだけ値を返す。
 * 起動中の借り（FIRE_LEASE_MS）・待っていない・時刻が過ぎた依頼は null
 */
export function fireWaitOf(
  row: { rateLimited: boolean; leaseUntil: number | null; port: string | null },
  now: number,
): FireWait | null {
  if (!row.rateLimited || row.leaseUntil === null || row.leaseUntil <= now) return null;
  return { until: row.leaseUntil, port: row.port };
}

/** 上限で待っている口（`GET /state` の ports。Issue #201）。port: 口の名前・limitedUntil: 待つ終わりの時刻 */
export type LimitedPortView = { port: string; limitedUntil: number };
