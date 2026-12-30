/** 配る前に、Worker の今の名前と、GitHub の環境から配る名前を突き合わせる */

import { byCodeUnit } from "../../flow/core/order.ts";
import type { WorkerBinding } from "./env-bindings.ts";
import { ENV_NAMES, isKnownEnvName, lackingEither, missingOf } from "./env-names.ts";

/** GitHub の環境から配る名前（値は持たない） */
export type ProvidedNames = { vars: readonly string[]; secrets: readonly string[] };

type PlacementCheck = {
  /** 表にある変数で、Cloudflare にだけあるもの。配ると消えるので、配る前に止める */
  cloudflareOnlyVars: string[];
  /** 表にある秘密の値で、Cloudflare にだけあるもの。配りでは消えないので止めない */
  cloudflareOnlySecrets: string[];
  /** 表に無い名前で Cloudflare にあるもの（もう読まない）。変数は配ると消え、秘密の値は残る */
  unknownVars: string[];
  unknownSecrets: string[];
  /** 必ず要る秘密の値で、GitHub にも Cloudflare にも無いもの */
  missingRequired: string[];
  /** どの組もそろわない EITHER。1 つが「組 か 組」の文（組の中は・でつなぐ） */
  missingEither: string[];
  /**
   * GitHub から変数として配る名前で、Cloudflare に秘密の値として残っているもの。配りは秘密の値を残すので、
   * 同じ名前の変数を送ると Cloudflare に断られる。配る前に止める（Cloudflare の秘密の値を消してから配る）
   */
  secretsBlockingVars: string[];
};

/** 変数は wrangler.jsonc の vars が `plain_text`・`json` になる。ほかの種類（D1・キューなど）は見ない */
const VAR_BINDINGS: ReadonlySet<string> = new Set(["plain_text", "json"]);
const SECRET_BINDINGS: ReadonlySet<string> = new Set(["secret_text"]);

function bindingKind(type: string): "var" | "secret" | null {
  if (VAR_BINDINGS.has(type)) return "var";
  return SECRET_BINDINGS.has(type) ? "secret" : null;
}

/** 配る名前と重なるものを拾うので、GitHub から配る名前を除く前の、全部の秘密の値を渡す */
const secretsBlocking = (cloudflareSecrets: readonly string[], vars: readonly string[]): string[] =>
  cloudflareSecrets.filter((name) => vars.includes(name));

function splitNotProvided(cloudflare: readonly WorkerBinding[], given: ReadonlySet<string>) {
  const rest = cloudflare.filter(({ name }) => !given.has(name));
  const namesOf = (kind: "var" | "secret", known: boolean): string[] =>
    rest
      .filter(({ name, type }) => bindingKind(type) === kind && isKnownEnvName(name) === known)
      .map(({ name }) => name);
  return {
    cloudflareOnlyVars: namesOf("var", true),
    cloudflareOnlySecrets: namesOf("secret", true),
    unknownVars: namesOf("var", false),
    unknownSecrets: namesOf("secret", false),
  };
}

/** Worker の今の名前と、GitHub の環境から配る名前を突き合わせる */
export function checkPlacement(
  cloudflare: readonly WorkerBinding[],
  provided: ProvidedNames,
): PlacementCheck {
  const cloudflareSecrets = cloudflare
    .filter(({ type }) => bindingKind(type) === "secret")
    .map(({ name }) => name);
  const secrets = new Set([...provided.secrets, ...cloudflareSecrets]);
  const out: PlacementCheck = {
    ...splitNotProvided(cloudflare, new Set([...provided.vars, ...provided.secrets])),
    missingRequired: missingOf(
      ENV_NAMES.filter((row) => row.kind === "secret" && row.need === "required"),
      secrets,
    ).required,
    // Cloudflare にだけある変数は配ると消えるので、数えない
    missingEither: lackingEither(new Set([...provided.vars, ...secrets])).map((sets) =>
      sets.map((set) => set.join("・")).join(" か "),
    ),
    secretsBlockingVars: secretsBlocking(cloudflareSecrets, provided.vars),
  };
  for (const list of Object.values(out)) list.sort(byCodeUnit);
  return out;
}
