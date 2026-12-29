import * as v from "valibot";

import { isAccountName } from "../../dispatch/core/account-name.ts";
import { record } from "../../flow/core/schema.ts";

/**
 * 管理画面から来る、口の登録の中身の確かめ（docs/design/console.md）
 */
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
/** 空は「付けない」 */
const isLabel = (label: string): boolean => label === "" || isAccountName(label);
const KIND = v.picklist(["", "refine", "implement"]);
/** 本体の Worker が使うのは FIRE_PORTS_PER_OWNER（既定 3）まで。上限を上げた配りのために、少し広く受ける */
const SLOT = v.pipe(v.number(), v.safeInteger(), v.minValue(0), v.maxValue(9));

const placeEntries = {
  repository: v.pipe(v.string(), v.regex(REPOSITORY)),
  kind: KIND,
  slot: SLOT,
};

const LABEL = v.pipe(v.string(), v.trim(), v.check(isLabel));

const secretEntries = {
  url: v.pipe(v.string(), v.maxLength(2000)),
  token: v.pipe(v.string(), v.minLength(8), v.maxLength(4000), v.regex(/^\S+$/u)),
};

const registerSchema = record({
  ...placeEntries,
  ...secretEntries,
  label: v.optional(LABEL, ""),
});

const renameSchema = record({ ...placeEntries, label: LABEL });

const removeSchema = record({ ...placeEntries, login: v.optional(v.string()) });

/** 判定用の Routine（アカウントに 1 つなので、置き場は無い） */
const askRoutineSchema = record(secretEntries);

export type RegisterInput = v.InferOutput<typeof registerSchema>;
type RenameInput = v.InferOutput<typeof renameSchema>;
type RemoveInput = v.InferOutput<typeof removeSchema>;

const DEFAULT_FIRE_HOSTS = ["api.anthropic.com"];

/** 許すホストの並び（コンマ区切り）。置いていなければ既定 */
export function fireHosts(raw: string | undefined): string[] {
  const hosts = (raw ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter((h) => h !== "");
  return hosts.length === 0 ? DEFAULT_FIRE_HOSTS : hosts;
}

/**
 * 起動の URL は、https で、許したホストだけ。本体の Worker は、この URL に回の札（claim_token）を送るので、
 * 人が好きな送り先を登録できると、札を外へ持ち出せる
 */
function isFireUrl(url: string, hosts: readonly string[]): boolean {
  const m = /^https:\/\/([a-z0-9.-]+)\/[^\s?#]+$/u.exec(url);
  return m !== null && hosts.includes(m[1] ?? "");
}

function parseFire<S extends v.GenericSchema<unknown, { url: string }>>(
  schema: S,
  body: unknown,
  hosts: readonly string[],
): v.InferOutput<S> | { problem: string } {
  const read = v.safeParse(schema, body);
  if (!read.success) return { problem: "起動用 API の中身の形が合いません" };
  if (!isFireUrl(read.output.url, hosts)) {
    return { problem: "起動の URL は、https で、許したホストのものだけです" };
  }
  return read.output;
}

export const parseRegister = (body: unknown, hosts: readonly string[]) =>
  parseFire(registerSchema, body, hosts);

export const parseAskRoutine = (body: unknown, hosts: readonly string[]) =>
  parseFire(askRoutineSchema, body, hosts);

export function parseRename(body: unknown): RenameInput | { problem: string } {
  const read = v.safeParse(renameSchema, body);
  return read.success ? read.output : { problem: "起動用 API の場所か名前の形が合いません" };
}

export function parseRemove(body: unknown): RemoveInput | { problem: string } {
  const read = v.safeParse(removeSchema, body);
  return read.success ? read.output : { problem: "起動用 API の場所の形が合いません" };
}

/** 管理する人（コンマ区切りのログイン名）。小文字で比べる */
export function isAdmin(raw: string | undefined, who: string): boolean {
  const me = who.toLowerCase();
  return (raw ?? "").split(",").some((name) => name.trim().toLowerCase() === me);
}
