// Vite の `?raw` で読む SQL ファイル（queries/*.sql）の型
declare module "*.sql?raw" {
  const sql: string;
  export default sql;
}

// Vite の `?raw` で読む Worker の設定（wrangler.jsonc。壊す試験が Cron の間隔を確かめる）
declare module "*.jsonc?raw" {
  const text: string;
  export default text;
}
