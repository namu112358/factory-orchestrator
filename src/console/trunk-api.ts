import { parseFacts } from "./core/modes.ts";
import { isAdmin } from "./core/ports-input.ts";
import {
  parseTrunkChange,
  savedTrunk,
  TRUNK_SETTINGS,
  type TrunkChange,
  trunkFeatures,
  usesMergify,
} from "./core/trunk.ts";
import { type ApiAnswer, type PortsEnv, refuse } from "./ports-api.ts";
import type { Session } from "./session.ts";
import { MALFORMED, rowNamed, whenReady, writeSetting } from "./settings-store.ts";
import { visible } from "./view.ts";

/**
 * Trunk 向けの機能（台帳の settings の TRUNK_*）を、リポジトリごとに入・切する（docs/design/console.md の
 * 「Trunk 向けの機能を入・切する」）。見るのは、そのリポジトリを GitHub で見られる人、変えるのは、マージの守りに関わるので、
 * 管理する人（CONSOLE_ADMINS）だけ
 */
type Row = {
  repository: string;
  settings: string;
  changed_by: string | null;
  changed_at: number | null;
};

/** ツールの名前の設定のうち、本体の Worker の環境の値に置いたもの（毎時の様子で伝わる） */
async function baseOf(env: PortsEnv, account: string): Promise<Record<string, string>> {
  const status = await env.DB.prepare("SELECT facts FROM worker_status WHERE account = ?")
    .bind(account)
    .first<{ facts: string }>();
  return parseFacts(status?.facts)?.tools ?? {};
}

async function rowsOf(env: PortsEnv, who: Session, account: string): Promise<Row[]> {
  const found = await env.DB.prepare(
    `SELECT r.repository, r.settings, c.changed_by, c.changed_at
     FROM repositories r
     LEFT JOIN trunk_feature_changes c ON c.id =
       (SELECT MAX(id) FROM trunk_feature_changes WHERE repository = r.repository)
     WHERE lower(r.repository) LIKE ?1 AND ${visible("r.repository", { id: "?2", account: "?3" })}
     ORDER BY r.repository`,
  )
    .bind(`${account}/%`, who.view, account)
    .all<Row>();
  return found.results;
}

export const listTrunk = (env: PortsEnv, who: Session, account: string): Promise<ApiAnswer> =>
  whenReady(async () => {
    const [rows, base] = await Promise.all([rowsOf(env, who, account), baseOf(env, account)]);
    return {
      status: 200,
      body: {
        admin: isAdmin(env.CONSOLE_ADMINS, who.login),
        // 設定の中身は返さない（ここに要らない値が入っている）
        repositories: rows.map(({ settings, ...shown }) => ({
          ...shown,
          features: trunkFeatures(settings),
          mergify: usesMergify(settings, base),
        })),
      },
    };
  });

async function store(
  env: PortsEnv,
  who: Session,
  given: { row: Row; from: boolean | null; asked: TrunkChange; now: number },
): Promise<ApiAnswer> {
  const { row, from, now } = given;
  const { feature, on } = given.asked;
  const note = env.DB.prepare(
    `INSERT INTO trunk_feature_changes (repository, feature, from_on, to_on, changed_by, changed_at)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6 WHERE changes() > 0`,
  ).bind(
    row.repository,
    feature,
    from === null ? null : Number(from),
    Number(on),
    who.login.toLowerCase(),
    now,
  );
  const setting = { row, name: TRUNK_SETTINGS[feature], value: String(on), now };
  const refused = await writeSetting(env, setting, note);
  return refused ?? { status: 200, body: { changed: true, on } };
}

/** 書かない理由（無ければ null）。もう頼んだ姿なら、画面が古くても断らない（返事だけが失われた後の送り直し） */
function refusal(
  { on: from, malformed }: ReturnType<typeof savedTrunk>,
  { on, shown }: TrunkChange,
): ApiAnswer | null {
  if (malformed) return MALFORMED;
  const now = from ?? false;
  return now === on || now === shown
    ? null
    : refuse(409, "画面の入・切が、今の設定と違います。読み直してください");
}

async function change(
  env: PortsEnv,
  who: Session,
  account: string,
  { asked, now }: { asked: TrunkChange; now: number },
): Promise<ApiAnswer> {
  const { repository, feature, on } = asked;
  const rows = await rowsOf(env, who, account);
  const row = rowNamed(rows, repository);
  if (row === undefined) return refuse(400, "本体の Worker が見ていないリポジトリです");
  const saved = savedTrunk(row.settings, feature);
  const refused = refusal(saved, asked);
  if (refused !== null) return refused;
  const from = saved.on;
  if ((from ?? false) === on) return { status: 200, body: { changed: false, on } };
  return store(env, who, { row, from, asked, now });
}

export async function changeTrunk(
  env: PortsEnv,
  who: Session,
  account: string,
  given: { body: unknown; now: number },
): Promise<ApiAnswer> {
  if (!isAdmin(env.CONSOLE_ADMINS, who.login)) {
    return refuse(403, "Trunk 向けの機能を入・切できるのは、管理する人だけです");
  }
  const asked = parseTrunkChange(given.body);
  if (asked === null) return refuse(400, "切り替えの中身の形が合いません");
  return await whenReady(() => change(env, who, account, { asked, now: given.now }));
}
