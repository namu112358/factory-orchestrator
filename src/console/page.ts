/**
 * 管理画面の 1 枚の画面。判定は持たず、API（src/console/ports-api.ts）を呼んで出すだけ。
 * 値は textContent で出す（HTML として組み立てない）。スクリプトとスタイルは、応答ごとの nonce のものだけを動かす
 */
const STYLE = `
:root { color-scheme: light dark; font-family: system-ui, sans-serif; }
body { max-width: 60rem; margin: 2rem auto; padding: 0 1rem; line-height: 1.6; }
table { border-collapse: collapse; width: 100%; }
th, td { border-bottom: 1px solid color-mix(in srgb, currentColor 20%, transparent); padding: .4rem .6rem; text-align: left; }
form { display: grid; grid-template-columns: 10rem 1fr; gap: .5rem .8rem; max-width: 40rem; }
input, select, button { font: inherit; padding: .3rem .5rem; }
button { cursor: pointer; }
.note { opacity: .75; font-size: .9rem; }
#message { min-height: 1.6rem; font-weight: 600; }
[hidden] { display: none !important; }
`;

/** テンプレートリテラルなので、中の文字列の改行は、バックスラッシュを 2 つ重ねて書く（1 つだと本物の改行になり、スクリプト全体が構文の誤りで動かない。test/core/console-page.test.ts） */
export const SCRIPT = `
const $ = (id) => document.getElementById(id);
const say = (text) => { $("message").textContent = text; };
const KINDS = { "": "分けない", refine: "refine（設計）", implement: "implement（実装）" };
let account = "";

async function call(path, method, body) {
  const response = await fetch(path, {
    method: method || "GET",
    headers: body ? { "content-type": "application/json", "x-factory-console": "1" } : {},
    body: body ? JSON.stringify(body) : undefined,
    credentials: "same-origin",
  });
  const answer = await response.json().catch(() => ({}));
  return { ok: response.ok, status: response.status, answer };
}

// 通信そのものの失敗（Access の期限切れで別のドメインへ飛ばされた、など）は、読み込み直せば Access が通し直す
const guard = (run) => (...args) => run(...args).catch(() => say("通信できませんでした。読み込み直してください"));

const cell = (row, text) => { const td = row.insertCell(); td.textContent = text; return td; };
const when = (ms) => (ms ? new Date(ms).toLocaleString() : "");
const lastOf = (p) => (p.last ? (p.last.result || "結果なし") + (p.last.http_status ? "（" + p.last.http_status + "）" : "") + " " + when(p.last.called_at) : "まだ無い");

function show(list) {
  $("ready").hidden = list.ready;
  $("repository").replaceChildren(...list.repositories.map((name) => new Option(name, name)));
  const body = $("ports");
  body.replaceChildren();
  for (const p of list.ports) {
    const row = body.insertRow();
    cell(row, p.login);
    cell(row, p.repository);
    cell(row, KINDS[p.kind] || p.kind);
    cell(row, String(p.slot + 1));
    cell(row, p.label);
    cell(row, "…" + p.token_tail);
    cell(row, when(p.updated_at));
    cell(row, p.current ? lastOf(p) : "鍵が替わったので、登録し直してください");
    const button = document.createElement("button");
    button.textContent = "消す";
    button.addEventListener("click", () => guard(remove)(p));
    cell(row, "").append(button);
  }
  $("empty").hidden = list.ports.length > 0;
  $("unregistered").hidden = list.registered;
  $("without").hidden = list.without.length === 0;
  $("without-names").textContent = list.without.join("、");
}

const MODES = { shadow: "shadow（見るだけ）", live: "live（動かす）", paused: "paused（止める）" };

async function setMode(repository, mode, confirmed) {
  const { ok, status, answer } = await call("/api/accounts/" + account + "/repositories", "PUT", { repository, mode, confirmed });
  if (status === 409 && answer.warnings) {
    const text = repository + " を live にする前に:\\n\\n・" + answer.warnings.join("\\n・") + "\\n\\nこのまま live にしますか？";
    if (confirm(text)) return setMode(repository, mode, true);
    say("切り替えませんでした");
  } else {
    say(ok ? repository + " を " + mode + " にしました" : answer.error || "切り替えられませんでした");
  }
  await loadModes();
}

function showModes(list) {
  const body = $("modes");
  body.replaceChildren();
  for (const r of list.repositories) {
    const row = body.insertRow();
    cell(row, r.repository);
    cell(row, MODES[r.mode] || r.mode);
    cell(row, String(r.ports));
    cell(row, r.mode === "live" ? "" : r.warnings.join(" ／ "));
    const actions = cell(row, "");
    if (!list.admin) continue;
    for (const mode of Object.keys(MODES)) {
      if (mode === r.mode) continue;
      const button = document.createElement("button");
      button.textContent = mode + " にする";
      button.addEventListener("click", () => guard(setMode)(r.repository, mode, false));
      actions.append(button, " ");
    }
  }
  const history = $("changes");
  history.replaceChildren();
  for (const c of list.changes) {
    const item = document.createElement("li");
    item.textContent = when(c.changed_at) + "　" + c.repository + "　" + c.from_mode + " → " + c.to_mode + "　" + c.changed_by;
    history.append(item);
  }
}

async function loadModes() {
  const { ok, answer } = await call("/api/accounts/" + account + "/repositories");
  if (ok) showModes(answer);
}

const LABEL_RESULTS = {
  calling: "途中", retry: "受け直し中", chosen: "途中", written: "付けた", recorded: "記録だけ", unchanged: "もう付いていた",
  "over-limit": "24 時間の上限", "bad-key": "キーを断られた", billing: "支払いの問題", rejected: "要求を断られた",
  unusable: "使えない答え", "gave-up": "あきらめた",
};

function showClaude(list) {
  const key = list.key;
  $("claude-key").textContent = key
    ? "…" + key.key_tail + "（" + when(key.updated_at) + "　" + key.updated_by + "）" + (key.current ? "" : "　鍵が替わったので、登録し直してください")
    : "まだ登録していません";
  $("claude-form").hidden = !(list.admin && list.ready);
  $("claude-remove").hidden = !(list.admin && key);
  const body = $("claude-runs");
  body.replaceChildren();
  for (const r of list.runs) {
    const row = body.insertRow();
    cell(row, r.repository + "#" + r.issue);
    cell(row, (LABEL_RESULTS[r.result] || r.result) + (r.http_status ? "（" + r.http_status + "）" : ""));
    cell(row, r.labels.split(",").join(" "));
    cell(row, r.model || "");
    cell(row, r.input_tokens + " / " + r.output_tokens);
    cell(row, when(r.updated_at));
  }
}

async function loadClaude() {
  const { ok, answer } = await call("/api/accounts/" + account + "/claude");
  $("claude-section").hidden = !ok;
  if (ok) showClaude(answer);
}

async function registerClaude(event) {
  event.preventDefault();
  const field = $("claude-input");
  const key = field.value.trim();
  field.value = "";
  const { ok, answer } = await call("/api/accounts/" + account + "/claude", "PUT", { key });
  say(ok ? "Claude API のキーを登録しました" : answer.error || "登録できませんでした");
  await loadClaude();
}

async function removeClaude() {
  if (!confirm(account + " の Claude API のキーを消しますか？（Issue のラベル付けが止まります）")) return;
  const { ok, answer } = await call("/api/accounts/" + account + "/claude", "DELETE", {});
  say(ok ? "Claude API のキーを消しました" : answer.error || "消せませんでした");
  await loadClaude();
}

async function load() {
  const { ok, answer } = await call("/api/accounts/" + account + "/ports");
  if (ok) show(answer); else say(answer.error || "読めませんでした");
  await loadModes();
  await loadClaude();
}

async function remove(p) {
  if (!confirm(p.login + " の口（" + p.repository + "・" + (p.slot + 1) + " 番め）を消しますか？")) return;
  const { ok, answer } = await call("/api/accounts/" + account + "/ports", "DELETE", {
    login: p.login, repository: p.repository, kind: p.kind, slot: p.slot,
  });
  say(ok ? "消しました" : answer.error || "消せませんでした");
  await load();
}

async function register(event) {
  event.preventDefault();
  const { ok, answer } = await call("/api/accounts/" + account + "/ports", "PUT", {
    repository: $("repository").value,
    kind: $("kind").value,
    slot: Number($("slot").value) - 1,
    label: $("label").value.trim(),
    url: $("url").value.trim(),
    token: $("token").value.trim(),
  });
  if (ok) { $("url").value = ""; $("token").value = ""; }
  say(ok ? "登録しました" : answer.error || "登録できませんでした");
  await load();
}

async function loadApps() {
  const { ok, answer } = await call("/api/apps");
  $("apps-section").hidden = !(ok && answer.admin);
  if (!ok) return;
  const body = $("apps");
  body.replaceChildren();
  for (const a of answer.apps) {
    const row = body.insertRow();
    cell(row, a.account);
    cell(row, a.slug);
    cell(row, when(a.updated_at) + "　" + a.updated_by);
    const link = document.createElement("a");
    link.href = "/auth/login?account=" + encodeURIComponent(a.account);
    link.textContent = "このアカウントでログイン";
    cell(row, "").append(link);
  }
}

// App Manifest は、ブラウザが GitHub へフォームで送る（管理画面の Worker からは送れない）
async function createApp(event, confirmed) {
  if (event) event.preventDefault();
  const body = { account: $("app-account").value, personal: $("app-personal").checked, confirmed: confirmed === true };
  const { ok, status, answer } = await call("/api/apps", "PUT", body);
  if (status === 409 && answer.warnings) {
    const text = body.account + " の GitHub App を作る前に:\\n\\n・" + answer.warnings.join("\\n・") + "\\n\\nこのまま作りますか？";
    if (confirm(text)) return createApp(null, true);
    return say("作りませんでした");
  }
  if (!ok) return say(answer.error || "作れませんでした");
  const form = document.createElement("form");
  form.method = "post";
  form.action = answer.action;
  const field = document.createElement("input");
  field.type = "hidden";
  field.name = "manifest";
  field.value = answer.manifest;
  form.append(field);
  document.body.append(form);
  form.submit();
}

async function start() {
  const { ok, answer } = await call("/api/me");
  $("signin").hidden = ok;
  $("app").hidden = !ok;
  if (!ok) return;
  $("who").textContent = answer.login;
  $("account").replaceChildren(...answer.accounts.map((name) => new Option(name, name)));
  $("none").hidden = answer.accounts.length > 0;
  account = answer.accounts[0] || "";
  $("account").addEventListener("change", () => { account = $("account").value; guard(load)(); });
  $("form").addEventListener("submit", guard(register));
  $("app-form").addEventListener("submit", guard(createApp));
  $("claude-form").addEventListener("submit", guard(registerClaude));
  $("claude-remove").addEventListener("click", guard(removeClaude));
  await loadApps();
  if (account) await load();
}
guard(start)();
`;

const BODY = `
<h1>係の管理</h1>
<p id="signin" hidden><a href="/auth/login">GitHub でログイン</a></p>
<p id="message" role="status"></p>
<main id="app" hidden>
  <p><span id="who"></span> さん　アカウント: <select id="account"></select></p>
  <p id="none" class="note" hidden>入れるアカウントがありません（GitHub App を入れたアカウントの、リポジトリに入れる人だけが使えます）。</p>
  <p id="ready" class="note" hidden>このアカウントの係が、まだ鍵を置いていません。登録はできません。</p>
  <table>
    <thead><tr><th>人</th><th>リポジトリ</th><th>仕事</th><th>順</th><th>名前</th><th>トークン</th><th>更新</th><th>最後の起動</th><th></th></tr></thead>
    <tbody id="ports"></tbody>
  </table>
  <p id="empty" class="note" hidden>登録した口はありません。</p>
  <p id="unregistered" class="note" hidden>あなたは、このアカウントに口を登録していません。係の環境の値に口があれば、それで起動されます。</p>
  <p id="without" hidden>あなたの口が無いリポジトリ: <strong id="without-names"></strong>（1 つでも登録した人は、環境の値の口を使いません。ここでは、あなたの Issue は起動されず、人の番になります）</p>
  <h2>登録する</h2>
  <form id="form" autocomplete="off">
    <label for="repository">リポジトリ</label><select id="repository" required></select>
    <label for="kind">仕事</label>
    <select id="kind"><option value="">分けない</option><option value="refine">refine（設計）</option><option value="implement">implement（実装）</option></select>
    <label for="slot">順（1 が先）</label><input id="slot" type="number" min="1" max="10" value="1" required>
    <label for="label">アカウントの名前</label><input id="label" maxlength="32" placeholder="任意。同じ Claude のアカウントの口に同じ名前">
    <label for="url">起動の URL</label><input id="url" type="url" required>
    <label for="token">トークン</label><input id="token" type="password" required autocomplete="off">
    <span></span><button type="submit">登録する</button>
  </form>
  <p class="note">同じリポジトリ・仕事・順に登録すると、上書きします。登録したトークンは、画面には末尾 4 文字しか出ません。</p>
  <section id="apps-section" hidden>
  <h2>GitHub App</h2>
  <table>
    <thead><tr><th>アカウント</th><th>App</th><th>作った時</th><th></th></tr></thead>
    <tbody id="apps"></tbody>
  </table>
  <form id="app-form">
    <label>アカウントの名前 <input id="app-account" required></label>
    <label><input id="app-personal" type="checkbox"> 個人のアカウント</label>
    <button>GitHub App を作る</button>
  </form>
  <p class="note">係の Worker を配ってから 1 時間以内に、作れるようになります。GitHub の画面で「作成」を押すと、ここに戻り、続けて App を入れる画面に進みます。</p>
  </section>
  <h2>リポジトリの動かし方</h2>
  <table>
    <thead><tr><th>リポジトリ</th><th>今</th><th>登録した口</th><th>live にする前の気がかり</th><th></th></tr></thead>
    <tbody id="modes"></tbody>
  </table>
  <p class="note">切り替えられるのは、管理する人だけです。係に効くまで、30 秒ほどかかります。</p>
  <ul id="changes" class="note"></ul>
  <section id="claude-section" hidden>
  <h2>Issue のラベル付け（Claude API）</h2>
  <p>キー: <span id="claude-key"></span> <button id="claude-remove" type="button" hidden>消す</button></p>
  <form id="claude-form" autocomplete="off" hidden>
    <label for="claude-input">Claude API のキー</label><input id="claude-input" type="password" required autocomplete="off">
    <span></span><button type="submit">登録する</button>
  </form>
  <p class="note">登録すると、このアカウントのリポジトリに作られた Issue の題と本文を Claude API に送り、危険度・手間・優先度のラベルを選びます。登録・差し替え・削除は、管理する人だけです。登録したキーは、画面には末尾 4 文字しか出ません。</p>
  <table>
    <thead><tr><th>Issue</th><th>結果</th><th>選んだラベル</th><th>モデル</th><th>トークン（入力 / 出力）</th><th>時刻</th></tr></thead>
    <tbody id="claude-runs"></tbody>
  </table>
  </section>
</main>
`;

export function consolePage(): Response {
  const nonce = crypto.getRandomValues(new Uint8Array(16)).toBase64();
  const html = `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>係の管理</title><style nonce="${nonce}">${STYLE}</style></head><body>${BODY}<script nonce="${nonce}">${SCRIPT}</script></body></html>`;
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action https://github.com; frame-ancestors 'none'`,
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    },
  });
}
