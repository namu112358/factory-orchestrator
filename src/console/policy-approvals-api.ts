import { notifyWorker, targetOf } from "./ask-worker.ts";
import { type ApproveAsk, approvalExpiry, parseApprove } from "./core/policy-approval.ts";
import { whenManaged } from "./managers.ts";
import {
  activeApproval,
  closedIn,
  LATEST_PROPOSALS,
  readPolicies,
} from "./policy-proposals-api.ts";
import { type ApiAnswer, type PortsEnv, refuse } from "./ports-api.ts";
import type { Session } from "./session.ts";
import { rowNamed } from "./settings-store.ts";

/** 方針の案の承認（docs/design/console.md の「方針の案」）。承認の元は、D1 の policy_approvals だけ */
const UNKNOWN = refuse(400, "本体の Worker が見ていないリポジトリです");
const CHANGED = refuse(409, "画面の案が、今の案と違います。読み直してください");
const CLOSED = refuse(409, "閉じた Issue の案は承認できません");
const TIMEOUT_MS = 20_000;

/**
 * 今の案が画面の文と同じときだけ、前の承認の取り消しと新しい承認を、1 つの書き込みで行う。
 * どちらの文にも同じ条件を付ける（片方にしか無いと、断った要求や二重押しで、有効な承認だけが消える）。
 * 同じ文の有効な承認があれば足さない
 */
async function store(env: PortsEnv, who: Session, asked: ApproveAsk, now: number) {
  const { issue, text } = asked;
  const at = [asked.repository.toLowerCase(), issue, text, now] as const;
  const by = who.login.toLowerCase();
  const shown = `FROM ${LATEST_PROPOSALS} WHERE repository = ?1 AND issue = ?2 AND text = ?3`;
  const active = `repository = ?1 AND issue = ?2 AND ${activeApproval("?4")}`;
  const [, added, kept] = await env.DB.batch<{ id: string; expires_at: number }>([
    env.DB.prepare(
      `UPDATE policy_approvals SET revoked_at = ?4, revoked_by = ?5
       WHERE ${active} AND text <> ?3 AND EXISTS (SELECT 1 ${shown})`,
    ).bind(...at, by),
    env.DB.prepare(
      `INSERT INTO policy_approvals
         (id, repository, issue, text, approved_by, approved_at, expires_at)
       SELECT ?6, repository, issue, text, ?5, ?4, ?7 ${shown}
         AND NOT EXISTS (SELECT 1 FROM policy_approvals WHERE ${active})`,
    ).bind(...at, by, crypto.randomUUID(), approvalExpiry(now)),
    env.DB.prepare(
      `SELECT id, expires_at FROM policy_approvals
       WHERE ${active} AND text = ?3 AND EXISTS (SELECT 1 ${shown})`,
    ).bind(...at),
  ]);
  const approval = kept?.results[0];
  return approval && { approved: (added?.meta.changes ?? 0) > 0, ...approval };
}

async function commented(env: PortsEnv, id: string): Promise<boolean> {
  const row = await env.DB.prepare("SELECT comment_id FROM policy_approvals WHERE id = ?")
    .bind(id)
    .first<{ comment_id: number | null }>();
  return typeof row?.comment_id === "number";
}

type Given = { asked: ApproveAsk; now: number; fetch: typeof fetch };

/** 本体の Worker に、承認を Issue にコメントさせる。書けなくても承認は有効で、もう一度押すと続きから書く */
async function tell(
  env: PortsEnv,
  who: Session,
  account: string,
  { id, asked, fetch: fetcher }: Given & { id: string },
): Promise<boolean> {
  if (await commented(env, id)) return true;
  const target = await targetOf(env, who, account, asked.repository);
  if (target === null || target.url === null) return false;
  await notifyWorker(`${target.url}/r/${target.repository}/policy`, id, {
    fetch: fetcher,
    timeoutMs: TIMEOUT_MS,
  });
  return commented(env, id);
}

async function approve(
  env: PortsEnv,
  who: Session,
  account: string,
  given: Given,
): Promise<ApiAnswer> {
  const { asked, now } = given;
  const { repositories, proposals } = await readPolicies(env, who, account, now);
  const row = rowNamed(repositories, asked.repository);
  if (row === undefined) return UNKNOWN;
  const proposal = rowNamed(
    proposals.filter(({ issue }) => issue === asked.issue),
    asked.repository,
  );
  if (proposal !== undefined && closedIn(row)(proposal)) return CLOSED;
  const stored = await store(env, who, asked, now);
  if (stored === undefined) return CHANGED;
  const comment = await tell(env, who, account, { ...given, id: stored.id });
  return { status: 200, body: { ...stored, commented: comment } };
}

export const approvePolicy = (
  env: PortsEnv,
  who: Session,
  account: string,
  { body, ...given }: { body: unknown; now: number; fetch: typeof fetch },
): Promise<ApiAnswer> =>
  whenManaged(env, who, account, {
    asked: parseApprove(body),
    malformed: "承認の中身の形が合いません",
    refused: "方針を承認できるのは、管理する人だけです",
    run: (asked) => approve(env, who, account, { ...given, asked }),
  });
