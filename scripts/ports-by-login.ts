/** 人ごとの起動の口（ROUTINE_FIRE_PORTS_BY_LOGIN）の名前と、値の分け方 */
import { portsVarName } from "../src/dispatch/core/ports.ts";
import { login } from "../src/flow/core/person.ts";

export const SECRET_PREFIX = "WORKER_SECRET_";
/**
 * 人ごとの起動の口をまとめて置く名前。ワークフローは環境の Secrets を toJSON(secrets) で渡し、GitHub はそのキーを
 * ステップの頭のログに出す（値だけ伏せる）。名前にログイン名を入れず、値の中に置く
 */
export const PORTS_BY_LOGIN = "ROUTINE_FIRE_PORTS_BY_LOGIN";

export const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * ROUTINE_FIRE_PORTS_BY_LOGIN の値を、人ごとの秘密の値に分ける。口の中身は Worker が確かめる（docs/design/routines.md）。
 * 誤りの文には、ログイン名を出さず、何番めの鍵かだけを出す
 */
export const portsByLogin = (
  raw: string,
): { secrets: Record<string, string>; errors: string[] } => {
  const errors: string[] = [];
  const secrets: Record<string, string> = {};
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    value = undefined;
  }
  if (!isObject(value))
    return {
      secrets,
      errors: [`${PORTS_BY_LOGIN} が {"<ログイン名>": [口の並び]} の形の JSON でない`],
    };
  Object.entries(value).forEach(([key, ports], i) => {
    const at = `${PORTS_BY_LOGIN} の ${i + 1} 番めの鍵`;
    const name = portsVarName(key);
    if (login(key) === null) errors.push(`${at}がログイン名の形でない`);
    else if (key.toLowerCase() === "default")
      errors.push(
        `${at}に default は使えない（既定の口の控えは ${SECRET_PREFIX}ROUTINE_FIRE_PORTS_DEFAULT に置く）`,
      );
    else if (typeof ports !== "object" || ports === null)
      errors.push(`${at}の値が口の設定（JSON の並びかオブジェクト）でない`);
    else if (name in secrets)
      errors.push(`${at}が、前の鍵と同じ人になる（大文字と小文字は区別しない）`);
    else secrets[name] = JSON.stringify(ports);
  });
  return { secrets, errors };
};
