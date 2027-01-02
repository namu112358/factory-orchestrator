import { pairModeOn } from "../flow/core/pair-mode.ts";
import { type PairMode, pairModeStep, parsePairModeChange } from "./core/pair-mode.ts";
import { isAdmin } from "./core/ports-input.ts";
import { type ApiAnswer, type PortsEnv, refuse } from "./ports-api.ts";
import type { Session } from "./session.ts";
import { whenReady } from "./settings-store.ts";

/**
 * 全リポジトリに共通の設定「2 体で実装する」を見る・変える（docs/design/console.md の「2 体で実装するモードを入・切する」）。
 * 値は、ログインした人みんなに見せる。変えるのと、変えた人を見るのは、CONSOLE_ADMINS の人だけ
 */
type Row = { mode: string; changed_by: string; changed_at: number };

// repository/pair-mode.ts の readPairMode は、読めないときも切と答える。画面が「読めない」と「切」を分けられるよう、ここでは投げる
const latest = (env: PortsEnv): Promise<Row | null> =>
  env.DB.prepare(
    "SELECT mode, changed_by, changed_at FROM pair_mode_changes ORDER BY id DESC LIMIT 1",
  ).first<Row>();

const modeOf = (row: Row | null): PairMode => (pairModeOn(row) ? "on" : "off");

export const showPairMode = (env: PortsEnv, who: Session): Promise<ApiAnswer> =>
  whenReady(async () => {
    const row = await latest(env);
    const admin = isAdmin(env.CONSOLE_ADMINS, who.login);
    const by = admin ? row : null;
    return {
      status: 200,
      body: {
        mode: modeOf(row),
        admin,
        changed_by: by?.changed_by ?? null,
        changed_at: by?.changed_at ?? null,
      },
    };
  });

/** 足せた行の数。読んでから書くまでに、ほかの人が同じ値にしていたら足さない（on のほかは切と読む。pairModeOn と同じ） */
async function write(env: PortsEnv, to: { mode: PairMode; by: string; now: number }) {
  const { meta } = await env.DB.prepare(
    `INSERT INTO pair_mode_changes (mode, changed_by, changed_at)
     SELECT ?1, ?2, ?3
     WHERE (coalesce((SELECT mode FROM pair_mode_changes ORDER BY id DESC LIMIT 1), 'off') = 'on')
       <> (?1 = 'on')`,
  )
    .bind(to.mode, to.by, to.now)
    .run();
  return meta.changes;
}

export async function changePairMode(
  env: PortsEnv,
  who: Session,
  { body, now }: { body: unknown; now: number },
): Promise<ApiAnswer> {
  const asked = parsePairModeChange(body);
  if (asked === null) return refuse(400, "切り替えの中身の形が合いません");
  if (!isAdmin(env.CONSOLE_ADMINS, who.login)) {
    return refuse(403, "2 体で実装するモードを変えられるのは、アカウントを管理する人だけです");
  }
  const { mode } = asked;
  return await whenReady(async () => {
    const step = pairModeStep(modeOf(await latest(env)), asked);
    if (step === "stale") {
      return refuse(409, "画面の設定が、今の設定と違います。読み直してください");
    }
    const written =
      step === "write" ? await write(env, { mode, by: who.login.toLowerCase(), now }) : 0;
    // 値は 2 つだけなので、足せなかったときの今の値は、頼んだ値に決まる
    return { status: 200, body: { changed: written > 0, mode } };
  });
}
