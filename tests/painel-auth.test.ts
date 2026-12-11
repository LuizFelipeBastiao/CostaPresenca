import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ContaPainel, ErroConta, LimiteTentativas, SENHA_PADRAO, Sessoes, USUARIO_PADRAO, pedidoDeFora } from "../src/painel/auth.js";

function arquivoTemporario(): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "cp-conta-")), "painel", "conta.json");
}

test("conta: sem arquivo e sem .env, fica sem acesso e recusa qualquer login", () => {
  const conta = ContaPainel.carregar(arquivoTemporario());
  assert.equal(conta.configurada, false);
  assert.equal(conta.autenticar("Admin", "qualquercoisa"), false);
});

test("conta: nasce do .env, grava só o hash e aceita usuário sem diferenciar maiúsculas", () => {
  const arquivo = arquivoTemporario();
  const conta = ContaPainel.carregar(arquivo, { usuario: "Admin", senha: "senha-forte-1" });
  assert.equal(conta.configurada, true);
  const gravado = fs.readFileSync(arquivo, "utf8");
  assert.doesNotMatch(gravado, /senha-forte-1/);
  assert.equal(conta.autenticar("admin", "senha-forte-1"), true);
  assert.equal(conta.autenticar("Admin", "senha-errada"), false);
  assert.equal(conta.autenticar("outro", "senha-forte-1"), false);
});

test("conta: depois de criada, o arquivo vale mais que o .env", () => {
  const arquivo = arquivoTemporario();
  ContaPainel.carregar(arquivo, { usuario: "Admin", senha: "senha-forte-1" });
  const relida = ContaPainel.carregar(arquivo, { usuario: "Outro", senha: "outra-senha-2" });
  assert.equal(relida.usuario, "Admin");
  assert.equal(relida.autenticar("Admin", "senha-forte-1"), true);
  assert.equal(relida.autenticar("Outro", "outra-senha-2"), false);
});

test("conta: troca de senha exige a senha atual e vale depois de reler o arquivo", () => {
  const arquivo = arquivoTemporario();
  const conta = ContaPainel.carregar(arquivo, { usuario: "Admin", senha: "senha-forte-1" });
  assert.throws(() => conta.alterar("errada", "Secretaria", "nova-senha-123"), ErroConta);
  assert.throws(() => conta.alterar("senha-forte-1", "Secretaria", "curta"), /pelo menos 8/);
  assert.throws(() => conta.alterar("senha-forte-1", "a b", "nova-senha-123"), /usuário/);
  conta.alterar("senha-forte-1", "Secretaria", "nova-senha-123");
  const relida = ContaPainel.carregar(arquivo);
  assert.equal(relida.usuario, "Secretaria");
  assert.equal(relida.autenticar("Secretaria", "nova-senha-123"), true);
  assert.equal(relida.autenticar("Secretaria", "senha-forte-1"), false);
});

test("conta: trocar só o usuário mantém a senha", () => {
  const conta = ContaPainel.carregar(arquivoTemporario(), { usuario: "Admin", senha: "senha-forte-1" });
  conta.alterar("senha-forte-1", "Diretora", "");
  assert.equal(conta.autenticar("Diretora", "senha-forte-1"), true);
});

test("conta: senha curta no .env não cria a conta", () => {
  assert.throws(() => ContaPainel.carregar(arquivoTemporario(), { usuario: "Admin", senha: "123" }), ErroConta);
});

test("sessões: expiram por inatividade e por duração máxima", () => {
  let agora = 0;
  const s = new Sessoes(1000, 5000, () => agora);
  const token = s.criar("Admin");
  agora = 900;
  assert.equal(s.validar(token), "Admin");
  agora = 1800; // 900 ms desde o último uso: ainda vale
  assert.equal(s.validar(token), "Admin");
  agora = 2900; // 1100 ms parado: expirou
  assert.equal(s.validar(token), null);

  const outro = s.criar("Admin");
  for (agora = 3000; agora <= 8000; agora += 500) s.validar(outro);
  assert.equal(s.validar(outro), null);
  assert.equal(s.validar(undefined), null);
  assert.equal(s.validar("inventado"), null);
});

test("sessões: trocar a senha derruba as outras sessões e mantém a atual", () => {
  const s = new Sessoes();
  const atual = s.criar("Admin");
  const outra = s.criar("Admin");
  s.encerrarOutras(atual, "Secretaria");
  assert.equal(s.validar(atual), "Secretaria");
  assert.equal(s.validar(outra), null);
});

test("limite: bloqueia depois de 5 erros e libera depois do prazo", () => {
  let agora = 0;
  const l = new LimiteTentativas(5, 60_000, 30_000, () => agora);
  for (let i = 0; i < 4; i++) l.registrarFalha("1.2.3.4");
  assert.equal(l.bloqueado("1.2.3.4"), 0);
  l.registrarFalha("1.2.3.4");
  assert.equal(l.bloqueado("1.2.3.4"), 30);
  assert.equal(l.bloqueado("5.6.7.8"), 0);
  agora = 30_001;
  assert.equal(l.bloqueado("1.2.3.4"), 0);
});

test("conta: sem nada no .env, nasce com o acesso padrão e marca que usa a senha padrão", () => {
  const conta = ContaPainel.carregar(arquivoTemporario(), { usuario: USUARIO_PADRAO, senha: SENHA_PADRAO });
  assert.equal(conta.autenticar("admin", SENHA_PADRAO), true);
  assert.equal(conta.usaSenhaPadrao, true);
  assert.throws(() => conta.alterar(SENHA_PADRAO, "Admin", SENHA_PADRAO), /diferente da senha padrão/);
  conta.alterar(SENHA_PADRAO, "Admin", "outra-senha-9");
  assert.equal(conta.usaSenhaPadrao, false);
});

test("pedidoDeFora: loopback sem proxy é local; com cabeçalho de proxy ou IP remoto é de fora", () => {
  const req = (remoteAddress: string, headers: Record<string, string> = {}) =>
    ({ socket: { remoteAddress }, headers }) as unknown as import("node:http").IncomingMessage;
  assert.equal(pedidoDeFora(req("127.0.0.1")), false);
  assert.equal(pedidoDeFora(req("::1")), false);
  assert.equal(pedidoDeFora(req("127.0.0.1", { "x-forwarded-for": "8.8.8.8" })), true);
  assert.equal(pedidoDeFora(req("192.168.0.10")), true);
});
