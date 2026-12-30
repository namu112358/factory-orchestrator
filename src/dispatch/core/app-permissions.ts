import { WRITE_PERMISSIONS } from "./write-permissions.ts";

/**
 * オーケストレーターが live で動くのに、App のインストールに要る権限（docs/runbooks/setup.md の「App は、Repository permissions を…」）。
 * 無くても倒す先のあるもの（Contents の書き込み・Webhooks の読み）は入れない
 */
export const APP_PERMISSIONS: Readonly<Record<string, "read" | "write">> = {
  checks: "read",
  contents: "read",
  ...WRITE_PERMISSIONS.issue,
  ...WRITE_PERMISSIONS.pull,
};

const LEVELS = ["read", "write", "admin"];

/** 足りない権限（`名前:要る段`）。granted は、インストールの permissions */
export function missingAppPermissions(granted: Readonly<Record<string, unknown>>): string[] {
  return Object.entries(APP_PERMISSIONS)
    .filter(([name, needed]) => {
      const have = granted[name];
      return LEVELS.indexOf(typeof have === "string" ? have : "") < LEVELS.indexOf(needed);
    })
    .map(([name, needed]) => `${name}:${needed}`);
}
