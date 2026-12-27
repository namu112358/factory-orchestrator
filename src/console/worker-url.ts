/** https の、パスの無い URL だけ（Webhook と戻り先を、オーケストレーターと管理画面の Worker の外へ向けさせない） */
export function originOf(raw: string): string | null {
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && url.username === "" && url.password === ""
      ? url.origin
      : null;
  } catch {
    return null;
  }
}
