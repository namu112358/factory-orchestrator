import {
  type ConnectionTest,
  factsOf,
  targetOf,
  testConnection,
  workerUrlOf,
} from "./ask-worker.ts";
import {
  parseSlackChannelChange,
  parseSlackTest,
  parseSlackUserChange,
  savedChannel,
  type SlackChannelChange,
  slackTestProblem,
  type SlackUserChange,
} from "./core/slack-target.ts";
import { listManaged } from "./managed-list.ts";
import { managesAccount, whenManaged } from "./managers.ts";
import { type ApiAnswer, type PortsEnv, refuse } from "./ports-api.ts";
import type { Session } from "./session.ts";
import { MALFORMED, rowNamed, whenReady, writeSetting } from "./settings-store.ts";
import { visible } from "./view.ts";

/**
 * Slack の宛先（人ごとの DM と、リポジトリごとのまとめのチャンネル）を登録し、試しに送る（docs/design/console.md の「連携」）。
 * 自分の DM の宛先はだれでも（個人のアカウントのコラボレーターを除く）、ほかの人の宛先はアカウントの連携を変えられる人、チャンネルはリポジトリの管理する人が変える
 */
type Given = { body: unknown; now: number };

const OTHERS = refuse(403, "ほかの人の宛先を変えられるのは、リポジトリを管理する人だけです");
const TAKEN = refuse(409, "このメンバー ID は、ほかの人のものとして登録されています");
const UNKNOWN_REPOSITORY = refuse(400, "本体の Worker が見ていないリポジトリです");

type User = { login: string; slack_id: string; updated_by: string; updated_at: number };

/** placed: 環境の値に置いた対応のうち、登録の無い人の分 */
export const listSlackUsers = (env: PortsEnv, who: Session, account: string): Promise<ApiAnswer> =>
  whenReady(async () => {
    const admin = await managesAccount(env, who, account);
    const self = who.login.toLowerCase();
    const { results } = await env.DB.prepare(
      "SELECT login, slack_id, updated_by, updated_at FROM slack_users WHERE account = ? ORDER BY login",
    )
      .bind(account)
      .all<User>();
    const facts = await factsOf(env, account);
    // 登録が 1 人でもあれば、本体の Worker は形の合う組だけを重ねるので、DM は止まらない
    const broken = facts?.slack_users_broken === true && results.length === 0;
    const placed = Object.entries((broken ? null : facts?.slack_users) ?? {})
      .filter(([login, id]) => !results.some((u) => u.login === login || u.slack_id === id))
      .map(([login, id]) => ({ login, slack_id: id }));
    const shown = ({ login }: { login: string }) => admin || login === self;
    return {
      status: 200,
      body: {
        login: self,
        admin,
        broken,
        users: results.filter(shown),
        placed: placed.filter(shown),
      },
    };
  });

/** 管理しない人が、自分の宛先を変えるのを断る理由（無ければ null）。ほかの人の ID を取ると、その人の知らせとボタンが使えなくなる */
async function refusalForSelf(
  env: PortsEnv,
  account: string,
  { login, slack_id: id }: SlackUserChange,
): Promise<ApiAnswer | null> {
  if (id === null) return null;
  const placed = (await factsOf(env, account))?.slack_users ?? null;
  if (placed === null) {
    return refuse(409, "本体の Worker を配ってから 1 時間以内に、登録できるようになります");
  }
  return Object.entries(placed).some(([name, used]) => used === id && name !== login)
    ? TAKEN
    : null;
}

/** 同じ ID を 2 人に登録すると、ボタンを押した人を決められない */
const putUser = (
  env: PortsEnv,
  { account, by, now }: { account: string; by: string; now: number },
  { login, slack_id: id }: { login: string; slack_id: string },
) =>
  env.DB.prepare(
    `INSERT INTO slack_users (account, login, slack_id, updated_by, updated_at)
     SELECT ?1, ?2, ?3, ?4, ?5
     WHERE NOT EXISTS (SELECT 1 FROM slack_users WHERE account = ?1 AND slack_id = ?3 AND login <> ?2)
     ON CONFLICT (account, login) DO UPDATE SET slack_id = excluded.slack_id,
       updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
  )
    .bind(account, login, id, by, now)
    .run();

async function storeUser(
  env: PortsEnv,
  at: { account: string; by: string; now: number },
  { login, slack_id: id }: SlackUserChange,
): Promise<ApiAnswer> {
  if (id === null) {
    await env.DB.prepare("DELETE FROM slack_users WHERE account = ? AND login = ?")
      .bind(at.account, login)
      .run();
    return { status: 200, body: { saved: true } };
  }
  const done = await putUser(env, at, { login, slack_id: id });
  return done.meta.changes === 0 ? TAKEN : { status: 200, body: { saved: true } };
}

/** 変えるのを断る理由（無ければ null） */
async function refusalFor(
  env: PortsEnv,
  who: Session,
  account: string,
  asked: SlackUserChange,
): Promise<ApiAnswer | null> {
  if (await managesAccount(env, who, account)) return null;
  return asked.login === who.login.toLowerCase() ? refusalForSelf(env, account, asked) : OTHERS;
}

export const changeSlackUser = (
  env: PortsEnv,
  who: Session,
  account: string,
  { body, now }: Given,
): Promise<ApiAnswer> =>
  whenReady(async () => {
    const asked = parseSlackUserChange(body);
    if (asked === null) return refuse(400, "ログイン名かメンバー ID の形が合いません");
    const refused = await refusalFor(env, who, account, asked);
    return refused ?? storeUser(env, { account, by: who.login.toLowerCase(), now }, asked);
  });

type Row = { repository: string; settings: string };

async function rowsOf(env: PortsEnv, who: Session, account: string): Promise<Row[]> {
  const found = await env.DB.prepare(
    `SELECT r.repository, r.settings FROM repositories r
     WHERE lower(r.repository) LIKE ?1 AND ${visible("r.repository", { id: "?2", account: "?3" })}
     ORDER BY r.repository`,
  )
    .bind(`${account}/%`, who.view, account)
    .all<Row>();
  return found.results;
}

export const listSlackChannels = (
  env: PortsEnv,
  who: Session,
  account: string,
): Promise<ApiAnswer> =>
  listManaged(env, who, account, {
    rows: rowsOf,
    chosen: (settings) => ({ channel: savedChannel(settings).channel }),
  });

async function storeChannel(
  env: PortsEnv,
  row: Row,
  { asked, now }: { asked: SlackChannelChange; now: number },
): Promise<ApiAnswer> {
  const { channel, malformed } = savedChannel(row.settings);
  if (malformed) return MALFORMED;
  const saved = { status: 200, body: { saved: true } };
  if (channel === asked.channel) return saved;
  if (channel !== asked.shown) {
    return refuse(409, "画面のチャンネルが、今の設定と違います。読み直してください");
  }
  const setting = { row, name: "SLACK_DIGEST_CHANNEL", value: asked.channel, now };
  return (await writeSetting(env, setting)) ?? saved;
}

export const changeSlackChannel = (
  env: PortsEnv,
  who: Session,
  account: string,
  { body, now }: Given,
): Promise<ApiAnswer> =>
  whenManaged(env, who, account, {
    asked: parseSlackChannelChange(body),
    malformed: "チャンネル ID の形が合いません",
    refused: "まとめのチャンネルを変えられるのは、管理する人だけです",
    run: async (asked) => {
      const row = rowNamed(await rowsOf(env, who, account), asked.repository);
      return row === undefined ? UNKNOWN_REPOSITORY : storeChannel(env, row, { asked, now });
    },
  });

async function sendTest(
  env: PortsEnv,
  test: Omit<ConnectionTest, "service">,
  to: Omit<Parameters<typeof testConnection>[2], "path">,
): Promise<ApiAnswer> {
  const result = await testConnection(
    env,
    { ...test, service: "slack" },
    { ...to, path: "slack-test" },
  );
  if (typeof result === "object") return result;
  return result === "sent"
    ? { status: 200, body: { sent: true } }
    : refuse(502, slackTestProblem(result));
}

type TestGiven = Given & { fetch: typeof globalThis.fetch };

const testSelf = (env: PortsEnv, account: string, by: string, given: TestGiven) =>
  whenReady(async () => {
    const url = await workerUrlOf(env, account);
    return sendTest(env, { repository: null, login: by, by }, { ...given, url });
  });

/** repository が null なら、頼んだ人への DM */
export function testSlack(
  env: PortsEnv,
  who: Session,
  account: string,
  given: TestGiven,
): Promise<ApiAnswer> {
  const asked = parseSlackTest(given.body);
  const by = who.login.toLowerCase();
  if (asked?.repository === null) return testSelf(env, account, by, given);
  return whenManaged(env, who, account, {
    asked: asked === null ? null : { repository: asked.repository },
    malformed: "送り先の形が合いません",
    refused: "チャンネルに試しに送れるのは、管理する人だけです",
    run: async ({ repository }) => {
      const target = await targetOf(env, who, account, repository);
      if (target === null) return UNKNOWN_REPOSITORY;
      const test = { repository: target.repository.toLowerCase(), login: null, by };
      return sendTest(env, test, { ...given, url: target.url });
    },
  });
}
