import { isAdmin } from "./core/ports-input.ts";
import { type ApiAnswer, type PortsEnv, refuse } from "./ports-api.ts";
import type { Session } from "./session.ts";
import { whenReady } from "./settings-store.ts";

/**
 * そのリポジトリの設定を変えてよいか（docs/design/console.md の「だれが何をできるか」）。
 * GitHub で Admin の権限を持つ人と、CONSOLE_ADMINS の人。見られるリポジトリかは見ないので、書く側は台帳の行も引く
 */
export async function managedBy(
  env: PortsEnv,
  who: Session,
  account: string,
): Promise<(repository: string) => boolean> {
  if (isAdmin(env.CONSOLE_ADMINS, who.login)) return () => true;
  const found = await env.DB.prepare(
    `SELECT managed.value AS repository
     FROM console_views v, json_each(v.admin_repositories) managed WHERE v.id = ? AND v.account = ?`,
  )
    .bind(who.view, account)
    .all<{ repository: string }>();
  const names = new Set(found.results.map((r) => r.repository));
  return (repository) => names.has(repository.toLowerCase());
}

/**
 * アカウントの全部のリポジトリに効く、連携の設定（Slack など）を変えてよいか（docs/design/console.md の「連携」）。
 * 台帳のどれかのリポジトリの Admin と、CONSOLE_ADMINS の人。台帳に無いリポジトリは数えない
 */
export async function managesAccount(
  env: PortsEnv,
  who: Session,
  account: string,
): Promise<boolean> {
  if (isAdmin(env.CONSOLE_ADMINS, who.login)) return true;
  const found = await env.DB.prepare(
    `SELECT 1 FROM console_views v, json_each(v.admin_repositories) managed
     JOIN repositories r ON lower(r.repository) = managed.value
     WHERE v.id = ? AND v.account = ? LIMIT 1`,
  )
    .bind(who.view, account)
    .first();
  return found !== null;
}

/** 一覧に出す行と、リポジトリごとに変えてよいか */
export const readManaged = <T>(
  env: PortsEnv,
  who: Session,
  account: string,
  read: (env: PortsEnv, who: Session, account: string) => Promise<T>,
): Promise<[T, (repository: string) => boolean]> =>
  Promise.all([read(env, who, account), managedBy(env, who, account)]);

type Rows<R> = (env: PortsEnv, who: Session, account: string) => Promise<R[]>;

/** 見られるリポジトリごとに、変えてよいかと、設定から選んだ値を返す（設定の中身は、ここに要らない値が入っているので返さない） */
export const listManaged = <R extends { repository: string; settings: string }>(
  env: PortsEnv,
  who: Session,
  account: string,
  { rows, chosen }: { rows: Rows<R>; chosen: (settings: string) => object },
): Promise<ApiAnswer> =>
  whenReady(async () => {
    const [found, manages] = await readManaged(env, who, account, rows);
    const repositories = found.map(({ settings, ...shown }) => ({
      ...shown,
      admin: manages(shown.repository),
      ...chosen(settings),
    }));
    return { status: 200, body: { repositories } };
  });

type Change<Asked> = {
  /** 読めた要求。形が合わなければ null */
  asked: Asked | null;
  /** 形が合わないときの文と、管理する人でないときの文 */
  malformed: string;
  refused: string;
  run: (asked: Asked) => Promise<ApiAnswer>;
};

/** 要求の形が合い、管理する人のときだけ、リポジトリの設定を変える */
export async function whenManaged<Asked extends { repository: string }>(
  env: PortsEnv,
  who: Session,
  account: string,
  { asked, malformed, refused, run }: Change<Asked>,
): Promise<ApiAnswer> {
  if (asked === null) return refuse(400, malformed);
  return await whenReady(async () => {
    const manages = await managedBy(env, who, account);
    return manages(asked.repository) ? run(asked) : refuse(403, refused);
  });
}
