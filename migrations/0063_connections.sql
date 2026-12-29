-- 管理画面から登録する、外のサービス（Slack など）の設定（docs/design/console.md の「連携」）。
-- 配る順: どちらが先でもよい。表が無い間、本体の Worker は環境の値で動き、管理画面は登録だけを断る。
CREATE TABLE IF NOT EXISTS connections (
  account TEXT NOT NULL CHECK (account = lower(trim(account)) AND account <> ''),
  service TEXT NOT NULL,
  key_id TEXT NOT NULL,
  wrapped_key TEXT NOT NULL,
  iv TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  shown TEXT NOT NULL,               -- 画面に出す値の JSON（ワークスペースの名前など。秘密の値は入れない）
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL,
  PRIMARY KEY (account, service)
);
