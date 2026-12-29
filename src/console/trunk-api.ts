import { parseFacts } from "./core/modes.ts";
import {
  cannotTurnOn,
  parseTrunkChange,
  stopsAutoMerge,
  TRUNK_SETTINGS,
  type TrunkChange,
  trunkOf,
} from "./core/trunk.ts";
import { managedBy, whenManaged } from "./managers.ts";
import { type ApiAnswer, type PortsEnv, refuse } from "./ports-api.ts";
import type { Session } from "./session.ts";
import { MALFORMED, rowNamed, whenReady, writeSetting } from "./settings-store.ts";
import { visible } from "./view.ts";

/**
 * Trunk 向けの機能と、マージの列に Trunk を使うか（台帳の settings の TRUNK_*・MERGE_QUEUE_CHECK）を、リポジトリごとに入・切する（docs/design/console.md の
 * 「Trunk 向けの機能を入・切する」）。見るのは、そのリポジトリを GitHub で見られる人、変えるのは、マージの守りに関わるので、
 * 管理する人（managers.ts）だけ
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
    const [rows, base, manages] = await Promise.all([
      rowsOf(env, who, account),
      baseOf(env, account),
      managedBy(env, who, account),
    ]);
    return {
      status: 200,
      body: {
        // 設定の中身は返さない（ここに要らない値が入っている）
        repositories: rows.map(({ settings, ...shown }) => {
          const { features, otherQueue } = trunkOf(settings, base);
          return {
            ...shown,
            admin: manages(shown.repository),
            features,
            other_queue: otherQueue,
          };
        }),
      },
    };
  });

type Turn = Readonly<{ feature: TrunkChange["feature"]; from: boolean | null; on: boolean }>;

async function store(
  env: PortsEnv,
  who: Session,
  given: { row: Row; turn: Turn; stopsAuto: boolean; now: number },
): Promise<ApiAnswer> {
  const { row, turn, stopsAuto, now } = given;
  const noteOf = ({ feature, from, on }: Turn) =>
    env.DB.prepare(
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
  const { name, value } = TRUNK_SETTINGS[turn.feature];
  const auto = TRUNK_SETTINGS["auto-merge"];
  const also = stopsAuto ? { [auto.name]: auto.value(false) } : {};
  const stopped: Turn[] = stopsAuto ? [{ feature: "auto-merge", from: true, on: false }] : [];
  const refused = await writeSetting(
    env,
    { row, name, value: value(turn.on), also, now },
    ...[turn, ...stopped].map(noteOf),
  );
  return refused ?? { status: 200, body: { changed: true, on: turn.on } };
}

const NEEDS = refuse(
  409,
  "Trunk Auto Merge は、マージの列に Trunk を使い、Trunk Merge Protection を入れたリポジトリだけで入れられます",
);

const OTHER_QUEUE = refuse(
  409,
  "Mergify でも Trunk でもない列を使う設定なので、ここからは変えられません",
);

function refusalOf(now: ReturnType<typeof trunkOf>, asked: TrunkChange): ApiAnswer | null {
  if (now.malformed) return MALFORMED;
  if (asked.feature === "queue" && now.otherQueue !== null) return OTHER_QUEUE;
  return cannotTurnOn(now.features, asked) ? NEEDS : null;
}

async function change(
  env: PortsEnv,
  who: Session,
  account: string,
  { asked, now }: { asked: TrunkChange; now: number },
): Promise<ApiAnswer> {
  const { feature, on } = asked;
  const [rows, base] = await Promise.all([rowsOf(env, who, account), baseOf(env, account)]);
  const row = rowNamed(rows, asked.repository);
  if (row === undefined) return refuse(400, "本体の Worker が見ていないリポジトリです");
  const current = trunkOf(row.settings, base);
  const { features, saved } = current;
  const refused = refusalOf(current, asked);
  if (refused !== null) return refused;
  const from = features[feature];
  if (from === on) return { status: 200, body: { changed: false, on } };
  const turn = { feature, from: saved(feature) ? from : null, on };
  return store(env, who, { row, turn, stopsAuto: stopsAutoMerge(features, asked), now });
}

export const changeTrunk = (
  env: PortsEnv,
  who: Session,
  account: string,
  given: { body: unknown; now: number },
): Promise<ApiAnswer> =>
  whenManaged(env, who, account, {
    asked: parseTrunkChange(given.body),
    malformed: "切り替えの中身の形が合いません",
    refused: "Trunk 向けの機能を入・切できるのは、管理する人だけです",
    run: (asked) => change(env, who, account, { asked, now: given.now }),
  });
