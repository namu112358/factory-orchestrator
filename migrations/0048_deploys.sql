-- 配布の記録（docs/design/worker.md の「配布の記録」）。管理画面の「ダッシュボード」が読む。
-- 配る順: どちらが先でもよい。表が無い間、本体の Worker は見張りと記録をせず（記録に出すだけ）、管理画面は記録が無いと出す。

-- 本体の Worker が毎時の仕事で、動いている版が変わったと気付いたときに 1 行足す（1 時間に 2 回配ると、後の 1 回だけが残る）
CREATE TABLE IF NOT EXISTS deploys (
  worker TEXT NOT NULL,          -- WORKER_PUBLIC_URL（D1 を共有する別の Worker と分ける）
  deployed_at INTEGER NOT NULL,  -- この版が動き始めた時刻（deploy_watches と同じ）
  version TEXT NOT NULL,         -- Cloudflare の版の ID。前にも出た ID なら、前の版に戻した
  sha TEXT,                      -- 配った commit（分からなければ NULL）
  guides TEXT NOT NULL,          -- 束ねた手順書（docs/jobs/）の指紋。前の行と違えば、手順書も変わった
  PRIMARY KEY (worker, deployed_at)
);
