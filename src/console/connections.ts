import type { Service } from "../dispatch/port-crypto.ts";
import { removeConnection, type Stored, storedConnection } from "./connection-store.ts";
import { managesAccount } from "./managers.ts";
import { type ApiAnswer, keyOf, type PortsEnv, refuse } from "./ports-api.ts";
import type { Session } from "./session.ts";
import { whenReady } from "./settings-store.ts";

/** 外のサービスの設定の API に共通の部分（docs/design/console.md の「連携」） */

const NOT_ALLOWED = refuse(403, "連携の設定を変えられるのは、リポジトリを管理する人だけです");

/** 変えてよい人のときだけ、変える */
export const whenAllowed = (
  env: PortsEnv,
  who: Session,
  account: string,
  run: () => Promise<ApiAnswer>,
): Promise<ApiAnswer> =>
  whenReady(async () => ((await managesAccount(env, who, account)) ? run() : NOT_ALLOWED));

export type Given = { body: unknown; now: number; fetch: typeof fetch };

type Register = (
  env: PortsEnv,
  at: { account: string; by: string; now: number },
  given: Given,
) => Promise<ApiAnswer>;

/** 変えてよい人の登録だけを、確かめて置く */
export const connecting =
  (register: Register) =>
  (env: PortsEnv, who: Session, account: string, given: Given): Promise<ApiAnswer> =>
    whenAllowed(env, who, account, () =>
      register(env, { account, by: who.login.toLowerCase(), now: given.now }, given),
    );

export const disconnecting =
  (service: Service) =>
  (env: PortsEnv, who: Session, account: string): Promise<ApiAnswer> =>
    whenAllowed(env, who, account, () => removeConnection(env, account, service));

/** 登録が無ければ、本体の Worker が環境の値で動いているかを出す */
const sourceOf = (stored: Stored | null, placed: boolean | null) => {
  if (stored !== null) return "stored";
  if (placed === null) return "unknown";
  return placed ? "env" : "none";
};

/** placed: 本体の Worker が環境の値で動いているか（まだ伝えていなければ null） */
export async function showConnection(
  env: PortsEnv,
  who: Session,
  { account, service, placed }: { account: string; service: Service; placed: boolean | null },
) {
  const own = await keyOf(env, account);
  const stored = await storedConnection(env, account, { service, keyId: own?.keyId });
  return {
    admin: await managesAccount(env, who, account),
    ready: own !== null,
    source: sourceOf(stored, placed),
    stored,
  };
}
