import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ESCOLA_FILTRO_PADRAO, interpretarConfig } from "../src/config.js";

const RAIZ = path.resolve(import.meta.dirname, "..");

test("config: o modelo já vem com a escola como ela aparece no filtro do Power BI", () => {
  const config = interpretarConfig(fs.readFileSync(path.join(RAIZ, "config", "reports.example.json"), "utf8"));
  assert.equal(config.context.escolaNome, "ARTHUR DA C SILVA");
  assert.equal(ESCOLA_FILTRO_PADRAO, "ARTHUR DA C SILVA");
});

test("config: sem context, usa o nome do filtro; o padrão antigo é trocado pelo novo", () => {
  const modelo = JSON.parse(fs.readFileSync(path.join(RAIZ, "config", "reports.example.json"), "utf8"));
  const { context: _ignorado, ...base } = modelo;
  assert.equal(interpretarConfig(JSON.stringify(base)).context.escolaNome, "ARTHUR DA C SILVA");
  const antigo = { ...base, context: { escolaNome: "ARTHUR DA COSTA E SILVA" } };
  assert.equal(interpretarConfig(JSON.stringify(antigo)).context.escolaNome, "ARTHUR DA C SILVA");
  const outra = { ...base, context: { escolaNome: "OUTRA ESCOLA" } };
  assert.equal(interpretarConfig(JSON.stringify(outra)).context.escolaNome, "OUTRA ESCOLA");
});

test("config: o modelo de notificações já traz o nome da escola para os pais", () => {
  const notif = JSON.parse(fs.readFileSync(path.join(RAIZ, "config", "notificacoes.example.json"), "utf8"));
  assert.equal(notif.escola.nome, "Colégio Estadual Cívico-Militar Marechal Arthur da Costa e Silva");
});
