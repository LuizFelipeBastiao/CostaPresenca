import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  aplicarRelatoriosVisitados,
  comandoColeta,
  etapaDaLinha,
  limparSessaoPowerBi,
  MENSAGEM_SESSAO_EXPIRADA,
  normalizarUrlRelatorio,
  resultadoDaColeta,
  tipoDoRelatorio
} from "../src/acoes-sistema.js";
import { lerConfiguracoes } from "../src/configuracoes.js";

const RAIZ_PROJETO = path.resolve(import.meta.dirname, "..");
const PRESENTE =
  "https://app.powerbi.com/groups/me/apps/3ba3686c-1e6b-43f3-b15b-533d58c91f91/reports/3613626f-4194-4a65-987d-f524c3e65747/ReportSection";
const APRENDIZAGEM =
  "https://app.powerbi.com/groups/me/apps/3ba3686c-1e6b-43f3-b15b-533d58c91f91/reports/11111111-2222-3333-4444-555555555555/ReportSection";

function raizTemporaria(): string {
  const raiz = fs.mkdtempSync(path.join(os.tmpdir(), "cp-relatorios-"));
  fs.mkdirSync(path.join(raiz, "config"));
  for (const f of ["reports.example.json", "notificacoes.example.json"]) {
    fs.copyFileSync(path.join(RAIZ_PROJETO, "config", f), path.join(raiz, "config", f));
  }
  return raiz;
}

test("normalizarUrlRelatorio aceita só relatório do Power BI e tira o ?...", () => {
  assert.equal(normalizarUrlRelatorio(PRESENTE + "?experience=power-bi"), PRESENTE);
  assert.equal(normalizarUrlRelatorio("https://app.powerbi.com/home"), null);
  assert.equal(normalizarUrlRelatorio("https://evil.example.com/reports/3613626f-4194-4a65-987d-f524c3e65747"), null);
  assert.equal(normalizarUrlRelatorio("http://app.powerbi.com/groups/me/reports/3613626f-4194-4a65-987d-f524c3e65747"), null);
  assert.equal(normalizarUrlRelatorio("lixo"), null);
});

test("tipoDoRelatorio reconhece pelo titulo da aba", () => {
  assert.equal(tipoDoRelatorio("2026 Presente Estadual - Power BI"), "presente");
  assert.equal(tipoDoRelatorio("Aprendizagem Paraná"), "aprendizagem");
  assert.equal(tipoDoRelatorio("Power BI"), null);
});

test("aplicarRelatoriosVisitados grava os enderecos reconhecidos", () => {
  const raiz = raizTemporaria();
  const gravados = aplicarRelatoriosVisitados(raiz, [
    { url: "https://app.powerbi.com/home", titulo: "Início" },
    { url: PRESENTE + "?experience=power-bi", titulo: "2026 Presente Estadual" },
    { url: APRENDIZAGEM + "?experience=power-bi", titulo: "Aprendizagem Paraná" }
  ]);
  assert.deepEqual(gravados, ["Presente Estadual", "Aprendizagem Paraná"]);
  const v = lerConfiguracoes(raiz).valores.powerbi;
  assert.equal(v.presente.url, PRESENTE);
  assert.equal(v.aprendizagem.url, APRENDIZAGEM);
  // Visitar de novo o mesmo relatório não regrava.
  assert.deepEqual(aplicarRelatoriosVisitados(raiz, [{ url: PRESENTE + "?x=1", titulo: "2026 Presente Estadual" }]), []);
});

test("aplicarRelatoriosVisitados: sem titulo, um unico relatorio vira Presente so se o campo estiver vazio", () => {
  const raiz = raizTemporaria();
  assert.deepEqual(aplicarRelatoriosVisitados(raiz, [{ url: PRESENTE, titulo: "" }]), ["Presente Estadual"]);
  // Com o campo preenchido, um relatório sem título reconhecível não troca nada.
  assert.deepEqual(aplicarRelatoriosVisitados(raiz, [{ url: APRENDIZAGEM, titulo: "Power BI" }]), []);
  assert.equal(lerConfiguracoes(raiz).valores.powerbi.presente.url, PRESENTE);
  // Dois relatórios sem título: não chuta.
  const outra = raizTemporaria();
  assert.deepEqual(aplicarRelatoriosVisitados(outra, [{ url: PRESENTE, titulo: "" }, { url: APRENDIZAGEM, titulo: "" }]), []);
});

test("etapaDaLinha le o andamento impresso pelos scripts", () => {
  assert.equal(etapaDaLinha("[3/5] Extracao nominal de presenca e faltas..."), "Etapa 3 de 5: Extracao nominal de presenca e faltas...");
  assert.equal(etapaDaLinha("[1-3/5] Coleta do Power BI ignorada"), "Etapa 1 a 3 de 5: Coleta do Power BI ignorada");
  assert.equal(etapaDaLinha("[AVISO] algo"), null);
});

test("comandoColeta usa o .bat no Windows e o .sh no Linux", () => {
  const win = comandoColeta("C:\\\\app", "win32");
  assert.equal(win.comando, "cmd.exe");
  assert.deepEqual(win.args, ["/d", "/c", "CostaPresenca.bat", "--coleta"]);
  const lin = comandoColeta("/home/escola/app", "linux");
  assert.equal(lin.comando, "/bin/bash");
  assert.equal(lin.args[1], "--coleta");
  assert.ok(lin.args[0]!.endsWith("costapresenca.sh"));
});

test("resultadoDaColeta: sessao expirada vira erro com instrucao, mesmo com codigo 0", () => {
  assert.deepEqual(resultadoDaColeta({ codigo: 0, avisos: ["Falha na extracao"], sessaoExpirada: true }), {
    status: "erro",
    mensagem: MENSAGEM_SESSAO_EXPIRADA
  });
  assert.equal(resultadoDaColeta({ codigo: 0, avisos: [], sessaoExpirada: false }).status, "concluido");
  assert.match(resultadoDaColeta({ codigo: 0, avisos: ["Sem CSV."], sessaoExpirada: false }).mensagem, /^Terminou com avisos: Sem CSV\./);
  assert.equal(resultadoDaColeta({ codigo: 1, avisos: [], sessaoExpirada: false }).status, "erro");
  assert.match(resultadoDaColeta({ codigo: null, erroAoIniciar: "spawn ENOENT", avisos: [], sessaoExpirada: false }).mensagem, /iniciar/);
});

test("limparSessaoPowerBi guarda o perfil como -antigo e mantem so a copia mais recente", async () => {
  const raiz = raizTemporaria();
  const perfil = path.join(raiz, ".auth", "powerbi-profile");
  assert.equal((await limparSessaoPowerBi(raiz)).limpo, false);

  fs.mkdirSync(perfil, { recursive: true });
  fs.writeFileSync(path.join(perfil, "Cookies"), "1");
  assert.equal((await limparSessaoPowerBi(raiz)).limpo, true);
  assert.equal(fs.existsSync(perfil), false);
  assert.equal(fs.readFileSync(path.join(raiz, ".auth", "powerbi-profile-antigo", "Cookies"), "utf8"), "1");

  fs.mkdirSync(perfil, { recursive: true });
  fs.writeFileSync(path.join(perfil, "Cookies"), "2");
  await limparSessaoPowerBi(raiz);
  assert.equal(fs.readFileSync(path.join(raiz, ".auth", "powerbi-profile-antigo", "Cookies"), "utf8"), "2");
});
