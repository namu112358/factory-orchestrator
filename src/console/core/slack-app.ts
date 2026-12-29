import * as v from "valibot";

import { record } from "../../flow/core/schema.ts";

/** 管理画面で登録する Slack の App（docs/design/console.md の「連携」） */

const SLACK_SCOPES = ["chat:write", "im:write"] as const;

/** Slack の App の名前の上限 */
const MAX_NAME = 35;

/** 権限とボタンの送り先を入れ済みの、Slack の App の作成の画面（App Manifest） */
export function slackAppUrl(account: string, workerUrl: string): string {
  const name = `factory-${account}`.slice(0, MAX_NAME);
  const manifest = {
    display_information: { name },
    features: {
      app_home: {
        home_tab_enabled: false,
        messages_tab_enabled: true,
        messages_tab_read_only_enabled: true,
      },
      bot_user: { display_name: name, always_online: true },
    },
    oauth_config: { scopes: { bot: SLACK_SCOPES } },
    settings: {
      interactivity: { is_enabled: true, request_url: `${workerUrl}/slack` },
      org_deploy_enabled: false,
      socket_mode_enabled: false,
      token_rotation_enabled: false,
    },
  };
  return `https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(JSON.stringify(manifest))}`;
}

const pasted = (shape: RegExp) => v.pipe(v.string(), v.trim(), v.maxLength(500), v.regex(shape));

const schema = record({
  bot_token: pasted(/^xoxb-[A-Za-z0-9-]{10,}$/u),
  signing_secret: pasted(/^[A-Za-z0-9]{16,}$/u),
});

type SlackInput = v.InferOutput<typeof schema>;

export function parseSlackInput(body: unknown): SlackInput | null {
  const read = v.safeParse(schema, body);
  return read.success ? read.output : null;
}

const authSchema = v.union([
  v.object({ ok: v.literal(true), team: v.string(), user: v.string() }),
  v.object({ ok: v.literal(false), error: v.pipe(v.string(), v.regex(/^[a-z_]{1,60}$/u)) }),
]);

export type SlackAuth = v.InferOutput<typeof authSchema>;

export function parseSlackAuth(body: unknown): SlackAuth | null {
  const read = v.safeParse(authSchema, body);
  return read.success ? read.output : null;
}

/** トークンに足りない権限。Slack が答えに権限を付けなければ、足りないとは言わない */
export function missingScopes(header: string | null): string[] {
  if (header === null) return [];
  const granted = new Set(header.split(",").map((scope) => scope.trim()));
  return SLACK_SCOPES.filter((scope) => !granted.has(scope));
}
