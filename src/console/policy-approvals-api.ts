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

async function approve(
  env: PortsEnv,
  who: Session,
  account: string,
  { asked, now }: { asked: ApproveAsk; now: number },
): Promise<ApiAnswer> {
  const { repositories, proposals } = await readPolicies(env, who, account, now);
  const row = rowNamed(repositories, asked.repository);
  if (row === undefined) return UNKNOWN;
  const proposal = rowNamed(
    proposals.filter(({ issue }) => issue === asked.issue),
    asked.repository,
  );
  if (proposal !== undefined && closedIn(row)(proposal)) return CLOSED;
  const stored = await store(env, who, asked, now);
  return stored === undefined ? CHANGED : { status: 200, body: stored };
}

export const approvePolicy = (
  env: PortsEnv,
  who: Session,
  account: string,
  { body, now }: { body: unknown; now: number },
): Promise<ApiAnswer> =>
  whenManaged(env, who, account, {
    asked: parseApprove(body),
    malformed: "承認の中身の形が合いません",
    refused: "方針を承認できるのは、管理する人だけです",
    run: (asked) => approve(env, who, account, { asked, now }),
  });
