// Vite の `?raw` で読む SQL ファイル（queries/*.sql）の型
declare module "*.sql?raw" {
  const sql: string;
  export default sql;
}
