import { openApp, privatePortKey } from "./port-crypto.ts";

/**
 * 管理画面から作った GitHub App（D1 の github_apps。docs/design/console.md の「GitHub App を作る」）で動く。
 * 環境の値に App（GITHUB_APP_ID）がある Worker は、今までどおり環境の値で動く（D1 を読まない）。
 * 無い Worker は、自分のアカウント（GITHUB_ACCOUNT）の行を開けて、App の ID・秘密鍵・Webhook の秘密の値を重ねる。
 * Webhook の秘密の値は App のものなので、環境の値（配りが必ず求める）より、行の値を使う
 */
type AppEnv = {
  DB: D1Database;
  GITHUB_APP_ID?: string;
  GITHUB_ACCOUNT?: string;
  FIRE_PORTS_PRIVATE_KEY?: string;
};

type Overlay = {
  GITHUB_APP_ID: string;
  GITHUB_APP_PRIVATE_KEY: string;
  GITHUB_WEBHOOK_SECRET: string;
};

type Row = { app_id: number; key_id: string; wrapped_key: string; iv: string; ciphertext: string };

/** 行を読み直す間。Webhook のたびに D1 と RSA を使わない */
const FRESH_MS = 60_000;

/**
 * Webhook の署名が合わなかったときに、覚えを待たずに読み直す間。App を作った直後（作り直した直後）は、覚えが前の姿
 * （行が無い・前の App）のままで、新しい App の出来事を断ってしまう。合わない署名を送り続けられても、D1 を読むのは
 * この間に 1 回まで
 */
const RECHECK_MS = 5000;

const known = new Map<string, { at: number; overlay: Overlay | null }>();

export const accountOf = (env: { GITHUB_ACCOUNT?: string }): string =>
  (env.GITHUB_ACCOUNT ?? "").trim().toLowerCase();

async function read(env: AppEnv, account: string): Promise<Overlay | null> {
  const row = await env.DB.prepare(
    "SELECT app_id, key_id, wrapped_key, iv, ciphertext FROM github_apps WHERE account = ?",
  )
    .bind(account)
    .first<Row>();
  if (row === null) return null;
  const key = await privatePortKey(env.FIRE_PORTS_PRIVATE_KEY ?? "");
  const secret =
    key === null || key.keyId !== row.key_id
      ? null
      : await openApp(
          key,
          { account, appId: row.app_id },
          { wrappedKey: row.wrapped_key, iv: row.iv, ciphertext: row.ciphertext },
        );
  if (secret === null) {
    console.error(
      "登録した GitHub App の鍵を開けません（鍵を替えたなら、App を作り直してください）",
    );
    return null;
  }
  return {
    GITHUB_APP_ID: String(row.app_id),
    GITHUB_APP_PRIVATE_KEY: secret.pem,
    GITHUB_WEBHOOK_SECRET: secret.webhookSecret,
  };
}

/** D1 を読めない間は、前に読めた App のまま動く（表がまだ無い D1 も、ここを通る） */
async function overlayOf(
  env: AppEnv,
  account: string,
  at: { now: number; freshMs: number },
): Promise<Overlay | null> {
  const memo = known.get(account);
  if (memo !== undefined && at.now - memo.at < at.freshMs) return memo.overlay;
  try {
    const overlay = await read(env, account);
    known.set(account, { at: at.now, overlay });
    return overlay;
  } catch (error) {
    if (!(error instanceof Error && error.message.includes("no such table"))) {
      console.error("登録した GitHub App を読めませんでした", error);
    }
    const overlay = memo?.overlay ?? null;
    // 読めなかったことも覚える（読めない間に、要求のたびに D1 を読みに行かない）
    known.set(account, { at: at.now, overlay });
    return overlay;
  }
}

/** 行を重ねて作った env。環境の値に App を持つ Worker の env と見分ける */
const overlaid = new WeakSet<object>();

/** 登録した App が無ければ、渡した env そのもの */
export async function withStoredApp<E extends AppEnv>(env: E, now = Date.now()): Promise<E> {
  const account = accountOf(env);
  if ((env.GITHUB_APP_ID ?? "").trim() !== "" || account === "") return env;
  const overlay = await overlayOf(env, account, { now, freshMs: FRESH_MS });
  if (overlay === null) return env;
  const merged = { ...env, ...overlay };
  overlaid.add(merged);
  return merged;
}

/**
 * Webhook の署名が合わなかったときに呼ぶ。行を読み直して、Webhook の秘密の値が `env`（`withStoredApp` の答え）と
 * 違っていれば、新しい値を重ねた env を返す（確かめ直す）。同じ・読み直さない・環境の値の App で動く Worker は null
 */
export async function recheckStoredApp<E extends AppEnv & { GITHUB_WEBHOOK_SECRET?: string }>(
  env: E,
  now = Date.now(),
): Promise<E | null> {
  const account = accountOf(env);
  const ownApp = (env.GITHUB_APP_ID ?? "").trim() !== "" && !overlaid.has(env);
  if (ownApp || account === "") return null;
  const overlay = await overlayOf(env, account, { now, freshMs: RECHECK_MS });
  return overlay === null || overlay.GITHUB_WEBHOOK_SECRET === env.GITHUB_WEBHOOK_SECRET
    ? null
    : { ...env, ...overlay };
}

/** テストのあいだで、覚えを持ち越さない */
export function forgetStoredApps(): void {
  known.clear();
}
