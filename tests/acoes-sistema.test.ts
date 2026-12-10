import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ErroAcaoSistema,
  NOME_TAREFA_DIARIA,
  agendarTarefaDiaria,
  consultarAgendamentoDiario,
  interpretarXmlTarefa,
  removerAgendamentoDiario,
  validarHorario,
  type ExecFn
} from "../src/acoes-sistema.js";

test("validarHorario aceita HH:MM valido e recusa formatos invalidos", () => {
  assert.equal(validarHorario("00:00"), "00:00");
  assert.equal(validarHorario(" 07:15 "), "07:15");
  assert.equal(validarHorario("17:30"), "17:30");
  assert.equal(validarHorario("23:59"), "23:59");

  for (const invalido of ["", "24:00", "17:60", "7:30", "17:30 && calc", "abc", 1730, null]) {
    assert.throws(() => validarHorario(invalido), ErroAcaoSistema);
  }
});

test("interpretarXmlTarefa extrai horario e detecta tarefa antiga", () => {
  const xmlAtual = `<?xml version="1.0" encoding="UTF-16"?>
  <Task><Triggers><CalendarTrigger>
    <StartBoundary>2026-12-02T17:30:00</StartBoundary>
  </CalendarTrigger></Triggers>
  <Actions><Exec>
    <Command>"C:\\CostaPresenca\\CostaPresenca.bat"</Command>
    <Arguments>--coleta</Arguments>
  </Exec></Actions></Task>`;

  const atual = interpretarXmlTarefa(xmlAtual);
  assert.equal(atual.horario, "17:30");
  assert.equal(atual.desatualizado, false);
  assert.match(atual.comando ?? "", /CostaPresenca\.bat" --coleta/);

  const xmlAntigo = `<Task><Triggers><CalendarTrigger>
    <StartBoundary>2026-11-19T08:15:00</StartBoundary>
  </CalendarTrigger></Triggers>
  <Actions><Exec>
    <Command>"C:\\CostaPresenca\\executar_coleta.bat"</Command>
  </Exec></Actions></Task>`;

  const antigo = interpretarXmlTarefa(xmlAntigo);
  assert.equal(antigo.horario, "08:15");
  assert.equal(antigo.desatualizado, true);
});

test("consultarAgendamentoDiario lida com tarefa existente, ausente e outro sistema", async () => {
  const foraWindows = await consultarAgendamentoDiario(async () => ({ stdout: "", stderr: "" }), "linux");
  assert.equal(foraWindows.suportado, false);
  assert.equal(foraWindows.ativo, false);

  const ausente = await consultarAgendamentoDiario(async () => {
    throw new Error("ERROR: The system cannot find the file specified.");
  }, "win32");
  assert.equal(ausente.suportado, true);
  assert.equal(ausente.ativo, false);

  const ativo = await consultarAgendamentoDiario(async () => ({
    stdout: `<Task><Triggers><CalendarTrigger><StartBoundary>2026-12-02T16:45:00</StartBoundary></CalendarTrigger></Triggers><Actions><Exec><Command>"C:\\app\\CostaPresenca.bat"</Command><Arguments>--coleta</Arguments></Exec></Actions></Task>`,
    stderr: ""
  }), "win32");
  assert.equal(ativo.ativo, true);
  assert.equal(ativo.horario, "16:45");
  assert.equal(ativo.desatualizado, false);
});

test("agendarTarefaDiaria monta argumentos seguros para schtasks e trata acesso negado", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agendar-"));
  const bat = path.join(dir, "CostaPresenca.bat");
  fs.writeFileSync(bat, "@echo off\n", "utf8");

  const chamadas: { cmd: string; args: string[] }[] = [];
  const fakeExec: ExecFn = async (cmd, args) => {
    chamadas.push({ cmd, args });
    return { stdout: "SUCCESS", stderr: "" };
  };

  const r = await agendarTarefaDiaria("18:05", dir, fakeExec, "win32");
  assert.equal(r.ativo, true);
  assert.equal(r.horario, "18:05");
  assert.equal(r.desatualizado, false);
  assert.equal(chamadas.length, 1);
  assert.equal(chamadas[0]!.cmd, "schtasks");
  assert.deepEqual(chamadas[0]!.args, [
    "/create",
    "/tn",
    NOME_TAREFA_DIARIA,
    "/tr",
    `"${bat}" --coleta`,
    "/sc",
    "daily",
    "/st",
    "18:05",
    "/f"
  ]);

  const execNegado: ExecFn = async () => {
    throw new Error("ERRO: Acesso negado.");
  };
  await assert.rejects(
    () => agendarTarefaDiaria("18:05", dir, execNegado, "win32"),
    /administrador/i
  );
});

test("removerAgendamentoDiario remove ou informa que nao existia", async () => {
  const ok = await removerAgendamentoDiario(async () => ({ stdout: "OK", stderr: "" }), "win32");
  assert.equal(ok.removido, true);

  const ausente = await removerAgendamentoDiario(async () => {
    throw new Error("O sistema não pode encontrar o arquivo especificado.");
  }, "win32");
  assert.equal(ausente.removido, false);
});
