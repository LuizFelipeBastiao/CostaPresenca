import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { atualizarTextoEnv, ErroConfiguracao, lerWhatsapp, salvarWhatsapp } from "../src/configuracoes.js";

function raizTemporaria(env?: string): string {
  const raiz = fs.mkdtempSync(path.join(os.tmpdir(), "cp-wa-"));
  if (env !== undefined) fs.writeFileSync(path.join(raiz, ".env"), env);
  return raiz;
}

const TOKEN = "EAAG" + "x".repeat(40);
const SECRET = "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6";

test("atualizarTextoEnv troca só as variáveis pedidas e preserva comentários", () => {
  const antes = "# comentario\r\nPORT=3000\r\nWHATSAPP_TOKEN=velho\r\nWHATSAPP_TOKEN=duplicado\r\n";
  const depois = atualizarTextoEnv(antes, { WHATSAPP_TOKEN: "novo", WHATSAPP_APP_SECRET: "s" });
  assert.equal(depois, "# comentario\r\nPORT=3000\r\nWHATSAPP_TOKEN=novo\r\nWHATSAPP_APP_SECRET=s\r\n");
});

test("salvarWhatsapp grava no .env e lerWhatsapp nunca devolve os segredos", () => {
  const raiz = raizTemporaria("PORT=3000\n");
  const r = salvarWhatsapp(raiz, { phoneNumberId: "123456789012", token: TOKEN, appSecret: SECRET, verifyToken: "minha-senha-123" });
  assert.deepEqual(r.alterados, ["Phone Number ID", "Token de acesso", "App Secret", "Verify token"]);
  const env = fs.readFileSync(path.join(raiz, ".env"), "utf8");
  assert.match(env, /^PORT=3000$/m);
  assert.match(env, new RegExp(`^WHATSAPP_TOKEN=${TOKEN}$`, "m"));

  const estado = lerWhatsapp(raiz);
  assert.deepEqual(estado.token, { variavel: "WHATSAPP_TOKEN", preenchido: true });
  assert.equal(estado.phoneNumberId.valor, "123456789012");
  assert.equal(estado.wabaId.preenchido, false);
  assert.ok(!JSON.stringify(estado).includes(SECRET));
});

test("campo em branco mantém o valor; apagar esvazia", () => {
  const raiz = raizTemporaria(`WHATSAPP_TOKEN=${TOKEN}\nWHATSAPP_WABA_ID=987654321\n`);
  assert.deepEqual(salvarWhatsapp(raiz, { token: "", wabaId: "" }).alterados, []);
  assert.deepEqual(salvarWhatsapp(raiz, { apagar: ["wabaId"] }).alterados, ["WhatsApp Business Account ID"]);
  const env = fs.readFileSync(path.join(raiz, ".env"), "utf8");
  assert.match(env, new RegExp(`^WHATSAPP_TOKEN=${TOKEN}$`, "m"));
  assert.match(env, /^WHATSAPP_WABA_ID=$/m);
});

test("valor com formato errado é recusado sem gravar nada", () => {
  const raiz = raizTemporaria("PORT=3000\n");
  assert.throws(() => salvarWhatsapp(raiz, { phoneNumberId: "12 34", token: TOKEN }), ErroConfiguracao);
  assert.throws(() => salvarWhatsapp(raiz, { token: "tem espaco e quebra\nPORT=1" }), ErroConfiguracao);
  assert.throws(() => salvarWhatsapp(raiz, { apagar: ["PORT"] }), ErroConfiguracao);
  assert.equal(fs.readFileSync(path.join(raiz, ".env"), "utf8"), "PORT=3000\n");
});

test("revelarWhatsapp devolve só campos conhecidos", async () => {
  const { revelarWhatsapp } = await import("../src/configuracoes.js");
  const raiz = raizTemporaria(`WHATSAPP_APP_SECRET=${SECRET}\nPAINEL_SENHA=nao-pode\n`);
  assert.equal(revelarWhatsapp(raiz, "appSecret"), SECRET);
  assert.throws(() => revelarWhatsapp(raiz, "PAINEL_SENHA"), ErroConfiguracao);
  assert.throws(() => revelarWhatsapp(raiz, undefined), ErroConfiguracao);
});
