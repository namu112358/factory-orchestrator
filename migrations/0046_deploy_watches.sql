-- 配った後の見張り（docs/design/worker.md の「配った後の見張り」）。
-- 配る順: どちらが先でもよい。表が無い間、本体の Worker は見張らず（記録に出すだけ）、ほかの毎時の仕事は続ける。

-- 1 つの Worker に 1 行で、毎時上書きする（履歴は残さない。知らせた記録は slack_notices に残る）
CREATE TABLE IF NOT EXISTS deploy_watches (
  worker TEXT PRIMARY KEY NOT NULL,  -- WORKER_PUBLIC_URL（D1 を共有する別の Worker と分ける）
  version TEXT NOT NULL,             -- 今動いている Cloudflare の版の ID
  deployed_at INTEGER NOT NULL,      -- この版が動き始めた時刻
  checked_at INTEGER NOT NULL,       -- この版が動いていると、最後に確かめた時刻
  notified_at INTEGER                -- 悪くなったと知らせた時刻（知らせていなければ NULL）
);
