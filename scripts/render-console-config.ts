/**
 * 管理画面の Worker の、配りの設定のファイルを作る道具（手順は docs/runbooks/console.md）。
 *
 *   node --experimental-strip-types scripts/render-console-config.ts [--out wrangler.console.local.jsonc] [--secrets-out <絶対パス>]
 *
 * wrangler.console.jsonc に、管理画面の GitHub の環境の値を差し込む。値は出力しない（名前だけ）。
 * 値は、ワークフローが環境の Secrets をまるごと JSON で渡す（GH_SECRETS）。無ければ環境変数から読む（手元）。
 * - CLOUDFLARE_ACCOUNT_ID: account_id
 * - CONSOLE_NAME: Worker の名前。無ければ、GitHub の環境の名前（DEPLOY_ENVIRONMENT）
 * - D1_DATABASE_NAME・D1_DATABASE_ID: 係の Worker と同じ D1。名前が無ければ factory-records。ID が無ければ Cloudflare から引く
 * - CONSOLE_SECRET_<名前>: 管理画面の Worker の秘密の値（名前は CONSOLE_VALUES。docs/design/console.md）。
 *   秘密でない値（Access のチームのドメインなど）も、公開のログに出さないよう、秘密の値として入れる
 */
import { DEFAULT_D1_NAME, derive } from "./deploy-lookups.ts";
import { readInside } from "./paths.ts";
import {
  parseArgs,
  parseJsonc,
  refuse,
  runAsScript,
  type WranglerConfig,
  writeRendered,
} from "./render-wrangler-config.ts";

const SECRET_PREFIX = "CONSOLE_SECRET_";

/** 管理画面の Worker の値。required は、無ければ画面がどの道も閉じる値 */
export const CONSOLE_VALUES = {
  required: [
    "ACCESS_TEAM_DOMAIN",
    "ACCESS_AUD",
    "CONSOLE_SESSION_KEY",
    "GITHUB_APP_CLIENT_ID",
    "GITHUB_APP_CLIENT_SECRET",
  ],
  optional: ["CONSOLE_ADMINS", "FIRE_URL_HOSTS", "GITHUB_API_URL", "GITHUB_WEB_URL"],
} as const;

type Env = Readonly<Record<string, string | undefined>>;

type Rendered =
  | { ok: true; config: WranglerConfig; secrets: Record<string, string> }
  | { ok: false; errors: string[] };

const text = (env: Env, name: string): string => (env[name] ?? "").trim();

/** GH_SECRETS（JSON）があれば、その値。無ければ環境変数 */
export function consoleValues(env: Env): Env {
  const raw = text(env, "GH_SECRETS");
  if (raw === "") return env;
  const given: unknown = JSON.parse(raw);
  const secrets = typeof given === "object" && given !== null ? (given as Env) : {};
  return { ...secrets, DEPLOY_ENVIRONMENT: env["DEPLOY_ENVIRONMENT"] };
}

function secretsOf(env: Env, errors: string[]): Record<string, string> {
  const secrets: Record<string, string> = {};
  for (const name of [...CONSOLE_VALUES.required, ...CONSOLE_VALUES.optional]) {
    const value = text(env, `${SECRET_PREFIX}${name}`);
    if (value !== "") secrets[name] = value;
  }
  for (const name of CONSOLE_VALUES.required) {
    if (secrets[name] === undefined) errors.push(`${SECRET_PREFIX}${name} が無い`);
  }
  return secrets;
}

export function renderConsoleConfig(base: unknown, env: Env, d1DatabaseId: string): Rendered {
  const errors: string[] = [];
  const accountId = text(env, "CLOUDFLARE_ACCOUNT_ID");
  const name = text(env, "CONSOLE_NAME") || text(env, "DEPLOY_ENVIRONMENT");
  if (!/^[0-9a-f]{32}$/u.test(accountId)) errors.push("CLOUDFLARE_ACCOUNT_ID が無いか、形が違う");
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/u.test(name))
    errors.push("Worker の名前（CONSOLE_NAME）が無いか、形が違う");
  if (!/^[0-9a-f-]{36}$/u.test(d1DatabaseId) || /^[0-]+$/u.test(d1DatabaseId)) {
    errors.push("D1 の ID（D1_DATABASE_ID）が無いか、形が違う");
  }
  const secrets = secretsOf(env, errors);
  if (errors.length > 0) return { ok: false, errors };
  const config = {
    ...(base as Record<string, unknown>),
    name,
    account_id: accountId,
    d1_databases: [
      {
        binding: "DB",
        database_name: text(env, "D1_DATABASE_NAME") || DEFAULT_D1_NAME,
        database_id: d1DatabaseId,
      },
    ],
  } as WranglerConfig;
  return { ok: true, config, secrets };
}

/** 置いた D1 の ID。無ければ、名前から Cloudflare に聞く */
async function databaseId(env: Env, errors: string[]): Promise<string> {
  const given = text(env, "D1_DATABASE_ID");
  if (given !== "") return given;
  const wanted = {
    accountId: text(env, "CLOUDFLARE_ACCOUNT_ID"),
    databaseName: text(env, "D1_DATABASE_NAME") || DEFAULT_D1_NAME,
  };
  return (await derive(wanted, env["CLOUDFLARE_API_TOKEN"], errors)).d1DatabaseId ?? "";
}

const main = async (): Promise<number> => {
  const opts = parseArgs(["--base", "wrangler.console.jsonc", ...process.argv.slice(2)]);
  const env = consoleValues(process.env);
  const errors: string[] = [];
  const d1 = await databaseId(env, errors);
  const rendered = renderConsoleConfig(parseJsonc(readInside(opts.base, process.cwd())), env, d1);
  if (!rendered.ok) {
    return refuse("管理画面の配りの設定を作れない（docs/runbooks/console.md）:", [
      ...errors,
      ...rendered.errors,
    ]);
  }
  if (errors.length > 0) return refuse("D1 の ID を引けない（docs/runbooks/console.md）:", errors);
  writeRendered(opts, rendered);
  console.log(`管理画面の配りの設定を書いた: ${opts.out}`);
  return 0;
};

await runAsScript(import.meta.filename, main);
