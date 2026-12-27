import { createStart } from "@tanstack/react-start";

/** 画面の中身は、ログインした人ごとに API から読む。サーバーでは外枠だけを作る */
export const startInstance = createStart(() => ({ defaultSsr: false }));
