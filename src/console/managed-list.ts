import { managedBy } from "./managers.ts";
import type { ApiAnswer, PortsEnv } from "./ports-api.ts";
import type { Session } from "./session.ts";
import { whenReady } from "./settings-store.ts";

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
