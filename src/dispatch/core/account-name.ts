/**
 * 起動用 API に付ける、Claude のアカウントを見分ける名前（口の値の `account`）。自分で決めた短い名前か、メールアドレス。
 * 管理画面の画面（console/src）も読むので、ほかのものを読まない
 */
const SHORT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/u;
const EMAIL = /^[!-?A-~]{1,64}@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/u;

export const ACCOUNT_NAME_MAX = 254;

export const isAccountName = (name: string): boolean =>
  name.length <= ACCOUNT_NAME_MAX && (SHORT.test(name) || EMAIL.test(name));

/** `GET /state` の答えは、調べたことの記録として公開の場所に写されうるので、メールアドレスは頭の 2 文字だけにする */
export const maskAccountName = (name: string): string =>
  name.includes("@") ? `${name.slice(0, name.indexOf("@")).slice(0, 2)}…@…` : name;
