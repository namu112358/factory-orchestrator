-- 管理画面から App Manifest で作った GitHub App（Issue #861。docs/design/console.md の「GitHub App を作る」）。
-- 配る順: どちらが先でもよい。表が無い間、係の Worker は環境の値の App で動き、管理画面は App を作る道を閉じる。

-- 1 つのアカウントに 1 行。秘密鍵と Webhook の秘密の値は、係の Worker の公開鍵（fire_port_keys）で暗号にして置く
-- （口と同じ形。開けられるのは、秘密鍵を持つ係の Worker だけ）。人のログインに使う Client secret は、管理画面の
-- Worker の鍵で暗号にして置く（開けられるのは、管理画面の Worker だけ）
CREATE TABLE IF NOT EXISTS github_apps (
  account TEXT PRIMARY KEY NOT NULL CHECK (account = lower(trim(account)) AND account <> ''),
  app_id INTEGER NOT NULL,
  slug TEXT NOT NULL,
  key_id TEXT NOT NULL,
  wrapped_key TEXT NOT NULL,
  iv TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  client_id TEXT NOT NULL,
  client_secret_iv TEXT NOT NULL,
  client_secret_ciphertext TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL
);
