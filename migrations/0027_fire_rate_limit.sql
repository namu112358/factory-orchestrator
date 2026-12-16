-- /fire の答えの、上限に関わるヘッダーを残す（Issue #186。src/core/dispatch.ts の fireRateLimit）。
-- どの列も NULL 可。応答を受けなかった試み（通信の失敗・設定の欠け・呼ばずに決めた結果）と、合うヘッダーが無い応答は NULL。
-- 今ある行は NULL のまま（埋めない）。
--
-- 番号: 0026 は migrations-next/0026_repository_split.sql（2 つめのリポジトリを配る前に migrations/ へ移す）に取ってあるので、
--   0027 にする。wrangler d1 migrations apply は当てていないファイルを名前の順に当てるので、0026 を後から移しても当てられる。
--
-- 配る順: 先に当て、その後で Worker を配る（逆にすると、配った Worker の routine_fire_attempts への書き込みが、
--   無い列で落ちる）。前の版の Worker は新しい列に触らないので、当てた後も書ける。
ALTER TABLE routine_fire_attempts ADD COLUMN rate_limit_headers TEXT;     -- 許可リストに合ったヘッダーの JSON（名前は小文字・値は文字列）
ALTER TABLE routine_fire_attempts ADD COLUMN rate_limit_remaining INTEGER; -- 残りの回数
ALTER TABLE routine_fire_attempts ADD COLUMN rate_limit_reset_at INTEGER;  -- 上限が戻る時刻（UNIX 時刻のミリ秒）
