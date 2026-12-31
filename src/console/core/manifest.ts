import { WEBHOOK_EVENTS } from "../../repository/core/provision.ts";

/**
 * GitHub App を App Manifest で作るときの中身（docs/design/console.md の「GitHub App を作る」）。
 * 権限は、本体の Worker が頼むもの（docs/runbooks/setup.md の「GitHub App」。読む: Metadata・Commit statuses、書く: Checks・Contents・Issues・
 * Pull requests）。出来事は、本体の Worker が Webhook で受けるもの
 */
export const MANIFEST_PERMISSIONS: Readonly<Record<string, "read" | "write">> = {
  checks: "write",
  contents: "write",
  issues: "write",
  metadata: "read",
  pull_requests: "write",
  statuses: "read",
};

const ACCOUNT = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/u;

/** GitHub のアカウントの名前（小文字）。形が合わなければ null */
export function accountName(raw: unknown): string | null {
  const name = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return ACCOUNT.test(name) ? name : null;
}

export function appManifest(given: { account: string; workerUrl: string; consoleUrl: string }) {
  return {
    // App の名前は GitHub 全体で 1 つ。アカウントの名前を入れて、ぶつかりにくくする
    name: `factory-${given.account}`,
    url: given.consoleUrl,
    hook_attributes: { url: `${given.workerUrl}/github`, active: true },
    redirect_url: `${given.consoleUrl}/app/created`,
    callback_urls: [`${given.consoleUrl}/auth/callback`],
    setup_url: `${given.consoleUrl}/app/installed/${given.account}`,
    setup_on_update: true,
    public: false,
    default_permissions: MANIFEST_PERMISSIONS,
    default_events: WEBHOOK_EVENTS,
    request_oauth_on_install: false,
  };
}

/**
 * App を入れる・見せるリポジトリを替える画面。もう入っていれば、GitHub がそのインストールの設定へ送る。
 * `slug` が分からなければ、アカウントに入っている App の一覧（入っている App しか出ない）
 */
export function installUrl(
  web: string,
  at: { account: string; slug: string | null; personal: boolean },
): string {
  if (at.slug !== null) return `${web}/apps/${at.slug}/installations/new`;
  return at.personal
    ? `${web}/settings/installations`
    : `${web}/organizations/${at.account}/settings/installations`;
}

/** 作成の画面。組織と個人のアカウントで、URL が違う */
export function createUrl(
  web: string,
  at: { account: string; personal: boolean; state: string },
): string {
  const path = at.personal
    ? "/settings/apps/new"
    : `/organizations/${at.account}/settings/apps/new`;
  return `${web}${path}?state=${encodeURIComponent(at.state)}`;
}

/**
 * App を作る前の気がかり（空なら無い）。`stored` は、画面から作ってもう置いてある App の名前（無ければ null）、
 * `workerApp` は、本体の Worker が App を持って動いているか（様子の `app`）。止めずに確かめるのは、様子が毎時で、
 * 環境の値から App を外して配り直した直後は古いままだから
 */
export function createWarnings(found: { stored: string | null; workerApp: boolean }): string[] {
  if (found.stored !== null) {
    return [
      `このアカウントには、画面から作った App（${found.stored}）がもうあります。作り直すと、本体の Worker は新しい App に切り替わり、前の App の鍵は読めなくなります（前の App は GitHub に残るので、要らなければ GitHub で消します）`,
    ];
  }
  return found.workerApp
    ? [
        "このアカウントの本体の Worker は、環境の値の GitHub App で動いています。画面から作った App は、環境の値から App の ID と鍵を外して配り直すまで使われません",
      ]
    : [];
}
