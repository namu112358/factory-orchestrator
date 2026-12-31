import { ownerPortOrderOf } from "../dispatch/core/owner-port-orders.ts";
import {
  type OwnPortOrderChange,
  parseOwnPortOrderChange,
  portOrderOf,
} from "./core/port-order.ts";
import { isAdmin } from "./core/ports-input.ts";
import { readOrders } from "./port-order-api.ts";
import { type ApiAnswer, type PortsEnv, refuse } from "./ports-api.ts";
import type { Session } from "./session.ts";
import { rowNamed, type SettingRow, whenReady } from "./settings-store.ts";

/**
 * 起動用 API の使い方を、ログインした人が自分の分だけ選ぶ（docs/design/console.md の「自分の使い方を選ぶ」）。
 * ほかの人の選択は、だれも書けない。見えるのは、ほかの人の起動用 API が見える人（CONSOLE_ADMINS）だけ
 */
async function read(env: PortsEnv, who: Session, account: string) {
  const me = who.login.toLowerCase();
  const [{ rows, base }, found] = await Promise.all([
    readOrders(env, who, account),
    env.DB.prepare(
      `SELECT repository, login, port_order FROM owner_port_orders
       WHERE repository LIKE ?1 AND (?2 = 1 OR login = ?3) ORDER BY login`,
    )
      .bind(`${account}/%`, isAdmin(env.CONSOLE_ADMINS, me) ? 1 : 0, me)
      .all<{ repository: string }>(),
  ]);
  const choices = (row: SettingRow) =>
    found.results
      .filter(({ repository }) => repository === row.repository.toLowerCase())
      .flatMap(ownerPortOrderOf);
  return { me, rows, base, choices };
}

export const listOwnPortOrders = (
  env: PortsEnv,
  who: Session,
  account: string,
): Promise<ApiAnswer> =>
  whenReady(async () => {
    const { rows, choices } = await read(env, who, account);
    const repositories = rows.map((row) => ({
      repository: row.repository,
      choices: choices(row),
    }));
    return { status: 200, body: { repositories } };
  });

async function store(
  env: PortsEnv,
  place: readonly [repository: string, login: string],
  { order, now }: { order: OwnPortOrderChange["order"]; now: number },
): Promise<void> {
  const statement =
    order === null
      ? env.DB.prepare("DELETE FROM owner_port_orders WHERE repository = ? AND login = ?").bind(
          ...place,
        )
      : env.DB.prepare(
          `INSERT INTO owner_port_orders (repository, login, port_order, updated_at)
           VALUES (?, ?, ?, ?) ON CONFLICT (repository, login) DO UPDATE SET
             port_order = excluded.port_order, updated_at = excluded.updated_at`,
        ).bind(...place, order, now);
  await statement.run();
}

/** もう頼んだ使い方になっていれば、画面の値が古くても断らない（返事だけが失われた後の送り直し） */
const stale = (now: OwnPortOrderChange["shown"], { order, shown }: OwnPortOrderChange): boolean =>
  now.own !== order && (now.own !== shown.own || now.shared !== shown.shared);

export async function changeOwnPortOrder(
  env: PortsEnv,
  who: Session,
  account: string,
  given: { body: unknown; now: number },
): Promise<ApiAnswer> {
  const asked = parseOwnPortOrderChange(given.body);
  if (asked === null) return refuse(400, "選んだ使い方の形が合いません");
  return await whenReady(async () => {
    const { me, rows, base, choices } = await read(env, who, account);
    const row = rowNamed(rows, asked.repository);
    if (row === undefined) return refuse(400, "本体の Worker が見ていないリポジトリです");
    const own = choices(row).find(({ login }) => login === me)?.order ?? null;
    if (stale({ own, shared: portOrderOf(row.settings, base).order }, asked)) {
      return refuse(409, "画面の使い方が、今の使い方と違います。読み直してください");
    }
    const { order } = asked;
    await store(env, [row.repository.toLowerCase(), me], { order, now: given.now });
    return { status: 200, body: { changed: true, order } };
  });
}
