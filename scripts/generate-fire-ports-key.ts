/**
 * D1 に登録した起動の口を開ける秘密鍵（FIRE_PORTS_PRIVATE_KEY。RSA の JWK）を作って、標準出力に出す。
 * 画面に出さないよう、GitHub の環境の Secrets に、そのまま流し込む（docs/design/routines.md の「登録した口」）:
 *   node scripts/generate-fire-ports-key.ts | gh secret set WORKER_SECRET_FIRE_PORTS_PRIVATE_KEY --env <環境の名前>
 * 鍵は Worker ごと（GitHub のアカウントごと）に作る。作り直すと、前の鍵で登録した口は開けなくなる（登録し直す）。
 */
import { webcrypto } from "node:crypto";

const pair = await webcrypto.subtle.generateKey(
  {
    name: "RSA-OAEP",
    modulusLength: 3072,
    publicExponent: new Uint8Array([1, 0, 1]),
    hash: "SHA-256",
  },
  true,
  ["encrypt", "decrypt"],
);
process.stdout.write(JSON.stringify(await webcrypto.subtle.exportKey("jwk", pair.privateKey)));
