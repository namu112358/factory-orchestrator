/** Slack の宛先の形と、テスト送信の、管理画面の Worker と本体の Worker の間の決まり */

export const SLACK_USER = /^[UW][A-Z0-9]{2,}$/u;
export const SLACK_CHANNEL = /^[CG][A-Z0-9]{2,}$/u;

/** 変数 SLACK_USERS（例: `{"octocat":"U0123ABCD"}`）。形の合わない組・読めない JSON は捨てる */
export function parseSlackUsers(text: string | undefined): Map<string, string> {
  const users = new Map<string, string>();
  if (!text) return users;
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return users;
  }
  if (typeof json !== "object" || json === null || Array.isArray(json)) return users;
  for (const [login, id] of Object.entries(json)) {
    if (login.length > 0 && typeof id === "string" && SLACK_USER.test(id)) {
      users.set(login.toLowerCase(), id);
    }
  }
  return users;
}

/** 誤りのときは、対応の無い人と分けて記録する（設定を直す手がかり） */
export function slackUsersBroken(text: string | undefined): boolean {
  if (!text) return false;
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return true;
  }
  if (typeof json !== "object" || json === null || Array.isArray(json)) return true;
  return Object.entries(json).some(
    ([login, id]) => login.length === 0 || typeof id !== "string" || !SLACK_USER.test(id),
  );
}

/** テスト送信の終わり方。Slack が断ったときは、Slack の誤りの名前がそのまま入る */
export type SlackTestResult =
  | "sent"
  | "paused"
  | "no-token"
  | "no-target"
  | "bad-slack-users"
  | "unreachable";
