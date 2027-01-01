/**
 * AI の回に変えさせないファイル（判定は core/protected-paths.ts）の設定を読み、PR を作る前に、ブランチが変えていないかを確かめる
 */
import { unreadSettingsOf } from "../repository/repository.ts";
import { appGithub } from "./app-github.ts";
import {
  type Compared,
  comparedOf,
  protectedInAll,
  type Protection,
  protectionOf,
} from "./core/protected-paths.ts";
import type { Deps } from "./deps.ts";

/** wrangler.jsonc に書かない任意の設定なので、生成した Env の型には無い */
export const protectionIn = (env: object): Protection =>
  protectionOf((env as { PROTECTED_PATHS?: string }).PROTECTED_PATHS, unreadSettingsOf(env));

async function comparedWith(
  env: Env,
  deps: Deps,
  { base, head }: { base: string; head: string },
): Promise<Compared | null> {
  try {
    const { ask } = await appGithub(env, 1, deps);
    const basehead = `${base}...${head}`;
    const { status, body } = await ask("GET /repos/{owner}/{repo}/compare/{basehead}", {
      basehead,
    });
    const compared = comparedOf(body);
    if (compared !== null) return compared;
    console.error("PR を作る前に、ブランチの差分を読めませんでした", { base, head, status });
  } catch (error) {
    console.error("PR を作る前に、ブランチの差分を読めませんでした", { base, head, error });
  }
  return null;
}

/**
 * ブランチが変えた、変えさせないファイル（bases のどれから見ても変わったもの）。差分を読めない・読み切れないときは、読めた範囲だけで
 * 答える（一時的な失敗や大きい PR で回を失わないため。PR ができた後に、チェック `merge-approval` が確かめる）。
 * 台帳を読めない間は、Worker の値が行の値と違うかもしれないので、断らない（チェックは必ず待たせる）
 */
export async function protectedInBranch(
  env: Env,
  deps: Deps,
  { bases, head }: { bases: readonly string[]; head: string },
): Promise<string[]> {
  const protection = protectionIn(env);
  if (protection.paths.length === 0 || protection.unread === "unavailable") return [];
  const compared = await Promise.all(bases.map((base) => comparedWith(env, deps, { base, head })));
  return protectedInAll(protection, compared);
}
