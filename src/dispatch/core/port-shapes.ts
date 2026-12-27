import * as v from "valibot";

import { record } from "../../flow/core/schema.ts";
import { isAccountName } from "./account-name.ts";

/**
 * 口の並びの形と、1 組の読み方（環境の値の口の core/ports.ts と、D1 に登録した口の core/stored-ports.ts が共に使う）
 */

/** トークンは秘密の値なので、記録に出さない */
export type RoutinePort = { url: string; token: string };

/**
 * index: 値（JSON）の中の位置（0 から。既定の口の並びは ROUTINE_FIRE_URL が 0、控えの 1 番めが 1）。
 * 口の名前の番号（`#<index + 1>`）はこの位置から作るので、形の合わない口を飛ばしても、D1 の番号と JSON の中の位置がずれない。
 */
export type PortSlot = { index: number; port: RoutinePort; account?: string };

/** 直しとレビューの起こし直しは、実装と同じブランチと権限を使うので implement から分けない */
export type PortKind = "refine" | "implement";

export const PORT_KINDS: readonly PortKind[] = ["refine", "implement"];

/** 仕事の種類の並び（kinds）を先に試し、無いか、どれも使えなければ、種類を分けない並び（shared。画面では「フォールバック」）を試す */
export type PortSet = {
  shared: readonly PortSlot[] | null;
  kinds: Partial<Record<PortKind, readonly PortSlot[]>>;
};

/** core の型（web-globals.d.ts）は URL.canParse を持たないので、読めない値は例外で見分ける */
function isHttpsUrl(s: string): boolean {
  try {
    return new URL(s).protocol === "https:";
  } catch {
    return false;
  }
}

const routinePortSchema = record({
  url: v.pipe(v.string(), v.check(isHttpsUrl)),
  token: v.pipe(v.string(), v.trim(), v.minLength(1)),
});

/** 同じアカウントを、書き方の違い（大文字と小文字・前後の空白）で別に数えないように、そろえて返す */
export const accountSchema = record({
  account: v.optional(v.pipe(v.string(), v.trim(), v.check(isAccountName), v.toLowerCase())),
});

export function routinePort(x: unknown): RoutinePort | null {
  const result = v.safeParse(routinePortSchema, x);
  return result.success ? result.output : null;
}

const hasAny = (set: PortSet): boolean =>
  (set.shared?.length ?? 0) > 0 || PORT_KINDS.some((k) => (set.kinds[k]?.length ?? 0) > 0);

export function unusable(set: PortSet, what: string): string[] {
  if (!hasAny(set)) return [`${what}に使える口が無いので、その人の Issue は起動しません`];
  if ((set.shared?.length ?? 0) > 0) return [];
  return PORT_KINDS.filter((kind) => set.kinds[kind]?.length === 0).map(
    (kind) => `${what}の ${kind} に使える口が無いので、その人の ${kind} の仕事は起動しません`,
  );
}
