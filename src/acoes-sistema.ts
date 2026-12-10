import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { launchAuthorizedContext, semTela } from "./browser.js";
import { loadConfig, type AppConfig } from "./config.js";
import { assertAllowedUrl } from "./safety.js";

export const NOME_TAREFA_DIARIA = "CostaPresenca_ColetaDiaria";

export class ErroAcaoSistema extends Error {}

export type ExecFn = (
  comando: string,
  args: string[],
  entrada?: string
) => Promise<{ stdout: string; stderr: string }>;

export interface EstadoAgendamento {
  suportado: boolean;
  ativo: boolean;
  horario: string | null;
  comando: string | null;
  desatualizado: boolean;
  tarefa: string;
}

export type StatusLoginPowerBi = "ocioso" | "aberto" | "concluido" | "erro";

export interface EstadoLoginPowerBi {
  status: StatusLoginPowerBi;
  mensagem: string;
  atualizadoEm: string | null;
}

function executarPadrao(comando: string, args: string[], entrada?: string): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const filho = spawn(comando, args, { windowsHide: true, timeout: 15_000 });
    let stdout = "";
    let stderr = "";
    filho.stdout.on("data", (d) => {
      if (stdout.length < 1024 * 1024) stdout += String(d);
    });
    filho.stderr.on("data", (d) => {
      if (stderr.length < 1024 * 1024) stderr += String(d);
    });
    filho.on("error", reject);
    filho.on("close", (codigo) => {
      if (codigo === 0) return resolve({ stdout, stderr });
      reject(Object.assign(new Error(`${comando} saiu com código ${codigo}: ${stderr.trim()}`), { stdout, stderr }));
    });
    filho.stdin.end(entrada ?? "");
  });
}

/** Sistemas em que o agendamento usa o crontab do usuário. */
function usaCron(plataforma: NodeJS.Platform): boolean {
  return plataforma === "linux" || plataforma === "darwin" || plataforma === "freebsd";
}

function semSuporte(): EstadoAgendamento {
  return {
    suportado: false,
    ativo: false,
    horario: null,
    comando: null,
    desatualizado: false,
    tarefa: NOME_TAREFA_DIARIA
  };
}

/** Valida horário no formato 24h HH:MM (ex.: "17:30", "07:15"). */
export function validarHorario(valor: unknown): string {
  const texto = typeof valor === "string" ? valor.trim() : "";
  if (!/^([01]\d|2[0-3]):([0-5]\d)$/.test(texto)) {
    throw new ErroAcaoSistema("Informe o horário no formato HH:MM (ex.: 17:30).");
  }
  return texto;
}

/**
 * Extrai horário e comando do XML exportado por `schtasks /query /xml`.
 * O XML não depende do idioma do Windows (português/inglês).
 */
export function interpretarXmlTarefa(
  xml: string
): Pick<EstadoAgendamento, "horario" | "comando" | "desatualizado"> {
  const mHorario = /<StartBoundary>[^<]*T(\d{2}:\d{2})(?::\d{2})?[^<]*<\/StartBoundary>/i.exec(xml);
  const mCmd = /<Command>([^<]+)<\/Command>/i.exec(xml);
  const mArgs = /<Arguments>([^<]*)<\/Arguments>/i.exec(xml);
  const cmd = mCmd?.[1]?.trim() ?? null;
  const args = mArgs?.[1]?.trim() ?? "";
  const comando = cmd ? (args ? `${cmd} ${args}` : cmd) : null;
  const desatualizado = comando !== null && !comando.toLowerCase().includes("costapresenca.bat");
  return {
    horario: mHorario?.[1] ?? null,
    comando,
    desatualizado
  };
}

function erroPermissao(err: unknown): boolean {
  const msg = String(err instanceof Error ? err.message : err) +
    String((err as { stderr?: unknown })?.stderr ?? "");
  return /acesso negado|access is denied|elevat/i.test(msg);
}

function erroNaoEncontrado(err: unknown): boolean {
  const msg = String(err instanceof Error ? err.message : err) +
    String((err as { stderr?: unknown })?.stderr ?? "");
  return /cannot find|n[aã]o (?:consegue|pode) encontrar|n[aã]o foi poss[ií]vel localizar|n[aã]o existe/i.test(msg);
}

export async function consultarAgendamentoDiario(
  exec: ExecFn = executarPadrao,
  plataforma: NodeJS.Platform = process.platform
): Promise<EstadoAgendamento> {
  if (usaCron(plataforma)) return consultarCron(exec);
  if (plataforma !== "win32") return semSuporte();
  try {
    const { stdout } = await exec("schtasks", ["/query", "/tn", NOME_TAREFA_DIARIA, "/xml"]);
    const info = interpretarXmlTarefa(stdout);
    return {
      suportado: true,
      ativo: true,
      ...info,
      tarefa: NOME_TAREFA_DIARIA
    };
  } catch {
    return {
      suportado: true,
      ativo: false,
      horario: null,
      comando: null,
      desatualizado: false,
      tarefa: NOME_TAREFA_DIARIA
    };
  }
}

export async function agendarTarefaDiaria(
  horarioBruto: unknown,
  raiz = process.cwd(),
  exec: ExecFn = executarPadrao,
  plataforma: NodeJS.Platform = process.platform
): Promise<EstadoAgendamento> {
  if (usaCron(plataforma)) return agendarCron(validarHorario(horarioBruto), raiz, exec);
  if (plataforma !== "win32") {
    throw new ErroAcaoSistema("O agendamento automático pelo painel não está disponível neste sistema.");
  }
  const horario = validarHorario(horarioBruto);
  const batPath = path.resolve(raiz, "CostaPresenca.bat");
  if (!fs.existsSync(batPath)) {
    throw new ErroAcaoSistema(`Arquivo não encontrado: ${batPath}`);
  }
  const comando = `"${batPath}" --coleta`;
  try {
    await exec("schtasks", [
      "/create",
      "/tn",
      NOME_TAREFA_DIARIA,
      "/tr",
      comando,
      "/sc",
      "daily",
      "/st",
      horario,
      "/f"
    ]);
  } catch (err) {
    if (erroPermissao(err)) {
      throw new ErroAcaoSistema(
        "O Windows pediu permissão de administrador para criar a tarefa. Feche o painel e abra o CostaPresenca.bat como Administrador para agendar."
      );
    }
    const detalhe = err instanceof Error ? err.message : String(err);
    throw new ErroAcaoSistema(`Não foi possível agendar a tarefa no Windows: ${detalhe}`);
  }
  return {
    suportado: true,
    ativo: true,
    horario,
    comando,
    desatualizado: false,
    tarefa: NOME_TAREFA_DIARIA
  };
}

export async function removerAgendamentoDiario(
  exec: ExecFn = executarPadrao,
  plataforma: NodeJS.Platform = process.platform
): Promise<{ removido: boolean; tarefa: string }> {
  if (usaCron(plataforma)) return removerCron(exec);
  if (plataforma !== "win32") {
    throw new ErroAcaoSistema("O agendamento automático pelo painel não está disponível neste sistema.");
  }
  try {
    await exec("schtasks", ["/delete", "/tn", NOME_TAREFA_DIARIA, "/f"]);
    return { removido: true, tarefa: NOME_TAREFA_DIARIA };
  } catch (err) {
    if (erroNaoEncontrado(err)) {
      return { removido: false, tarefa: NOME_TAREFA_DIARIA };
    }
    if (erroPermissao(err)) {
      throw new ErroAcaoSistema(
        "O Windows pediu permissão de administrador para remover a tarefa. Abra o CostaPresenca.bat como Administrador."
      );
    }
    const detalhe = err instanceof Error ? err.message : String(err);
    throw new ErroAcaoSistema(`Não foi possível remover a tarefa agendada: ${detalhe}`);
  }
}

// ---------- Agendamento no Linux (crontab do usuário) ----------

/** Comentário que marca, no crontab, a linha que pertence ao CostaPresença. */
export const MARCADOR_CRON = `# ${NOME_TAREFA_DIARIA}`;

/** Aspas simples de shell; no cron, "%" vira quebra de linha e precisa de "\\%". */
function aspasShell(valor: string): string {
  return `'${valor.replace(/'/g, `'\\''`)}'`;
}

function escaparCron(valor: string): string {
  return valor.replace(/%/g, "\\%");
}

/**
 * Monta a linha do crontab. O cron roda com PATH mínimo (sem o node do nvm,
 * por exemplo), então a linha leva o PATH de quem agendou. O costapresenca.sh
 * abre uma tela virtual (xvfb-run) sozinho quando não há DISPLAY.
 */
export function montarLinhaCron(horario: string, raiz: string, pathEnv = process.env.PATH ?? ""): string {
  const [hh, mm] = validarHorario(horario).split(":") as [string, string];
  const script = path.join(raiz, "costapresenca.sh");
  const comando =
    `cd ${aspasShell(raiz)} && mkdir -p data/logs && ` +
    `PATH=${aspasShell(pathEnv || "/usr/local/bin:/usr/bin:/bin")} /bin/bash ${aspasShell(script)} --coleta ` +
    `>> data/logs/coleta-agendada.log 2>&1`;
  return `${Number(mm)} ${Number(hh)} * * * ${escaparCron(comando)} ${MARCADOR_CRON}`;
}

/** Lê do crontab a linha do CostaPresença (se houver). */
export function interpretarCrontab(
  texto: string
): Pick<EstadoAgendamento, "ativo" | "horario" | "comando" | "desatualizado"> {
  const linha = texto.split(/\r?\n/).find((l) => !l.trim().startsWith("#") && l.includes(MARCADOR_CRON));
  if (!linha) return { ativo: false, horario: null, comando: null, desatualizado: false };
  const m = /^\s*(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+\*\s+(.*)$/.exec(linha);
  const horario = m ? `${m[2]!.padStart(2, "0")}:${m[1]!.padStart(2, "0")}` : null;
  const comando = (m?.[3] ?? linha).replace(MARCADOR_CRON, "").trim();
  return { ativo: true, horario, comando, desatualizado: !m || !comando.includes("costapresenca.sh") };
}

function semCrontab(err: unknown): boolean {
  const msg = String(err instanceof Error ? err.message : err) + String((err as { stderr?: unknown })?.stderr ?? "");
  return /no crontab for/i.test(msg);
}

function cronAusente(err: unknown): boolean {
  return (err as { code?: unknown })?.code === "ENOENT";
}

async function lerCrontab(exec: ExecFn): Promise<string> {
  try {
    return (await exec("crontab", ["-l"])).stdout;
  } catch (err) {
    if (semCrontab(err)) return "";
    throw err;
  }
}

function semLinhaDoCostaPresenca(texto: string): string[] {
  return texto.split(/\r?\n/).filter((l) => !l.includes(MARCADOR_CRON));
}

async function consultarCron(exec: ExecFn): Promise<EstadoAgendamento> {
  try {
    const info = interpretarCrontab(await lerCrontab(exec));
    return { suportado: true, ...info, tarefa: NOME_TAREFA_DIARIA };
  } catch (err) {
    if (cronAusente(err)) return semSuporte();
    return { suportado: true, ativo: false, horario: null, comando: null, desatualizado: false, tarefa: NOME_TAREFA_DIARIA };
  }
}

async function agendarCron(horario: string, raiz: string, exec: ExecFn): Promise<EstadoAgendamento> {
  const script = path.resolve(raiz, "costapresenca.sh");
  if (!fs.existsSync(script)) throw new ErroAcaoSistema(`Arquivo não encontrado: ${script}`);
  const linha = montarLinhaCron(horario, path.resolve(raiz));
  try {
    const linhas = semLinhaDoCostaPresenca(await lerCrontab(exec)).filter((l) => l.trim() !== "");
    await exec("crontab", ["-"], [...linhas, linha].join("\n") + "\n");
  } catch (err) {
    if (cronAusente(err)) {
      throw new ErroAcaoSistema("O cron não está instalado nesta máquina (sudo apt install cron).");
    }
    const detalhe = err instanceof Error ? err.message : String(err);
    throw new ErroAcaoSistema(`Não foi possível agendar no crontab: ${detalhe}`);
  }
  return {
    suportado: true,
    ativo: true,
    horario,
    comando: interpretarCrontab(linha).comando,
    desatualizado: false,
    tarefa: NOME_TAREFA_DIARIA
  };
}

async function removerCron(exec: ExecFn): Promise<{ removido: boolean; tarefa: string }> {
  try {
    const atual = await lerCrontab(exec);
    if (!interpretarCrontab(atual).ativo) return { removido: false, tarefa: NOME_TAREFA_DIARIA };
    const linhas = semLinhaDoCostaPresenca(atual).filter((l) => l.trim() !== "");
    await exec("crontab", ["-"], linhas.length > 0 ? linhas.join("\n") + "\n" : "");
    return { removido: true, tarefa: NOME_TAREFA_DIARIA };
  } catch (err) {
    if (cronAusente(err)) return { removido: false, tarefa: NOME_TAREFA_DIARIA };
    const detalhe = err instanceof Error ? err.message : String(err);
    throw new ErroAcaoSistema(`Não foi possível remover a coleta do crontab: ${detalhe}`);
  }
}

// ---------- Login institucional no Power BI ----------

let loginAtivo = false;
let estadoLogin: EstadoLoginPowerBi = {
  status: "ocioso",
  mensagem: "",
  atualizadoEm: null
};

export function obterEstadoLoginPowerBi(): EstadoLoginPowerBi {
  return { ...estadoLogin };
}

async function carregarConfigParaLogin(raiz: string): Promise<AppConfig> {
  const localPath = path.join(raiz, "config", "local.json");
  if (fs.existsSync(localPath)) {
    try {
      return await loadConfig(localPath);
    } catch {
      // Se local.json estiver incompleto ou com erro de JSON, usa o modelo para não travar o login.
    }
  }
  const modeloPath = path.join(raiz, "config", "reports.example.json");
  if (fs.existsSync(modeloPath)) {
    return await loadConfig(modeloPath);
  }
  throw new ErroAcaoSistema("Configuração do Power BI não encontrada (config/local.json).");
}

/**
 * Abre o navegador (Edge, Chrome ou Chromium; ver browser.ts) com o perfil persistente (.auth/powerbi-profile) em
 * https://app.powerbi.com/ para o operador concluir login + MFA.
 * A sessão é gravada automaticamente quando o operador fecha a janela do navegador.
 */
export async function iniciarLoginPowerBi(raiz = process.cwd()): Promise<EstadoLoginPowerBi> {
  if (loginAtivo) {
    throw new ErroAcaoSistema(
      "A janela de login do Power BI já está aberta no navegador. Conclua o login + MFA e feche a janela do navegador."
    );
  }

  const config = await carregarConfigParaLogin(raiz);
  if (semTela()) {
    throw new ErroAcaoSistema(
      "Este computador não tem tela para abrir o navegador (o painel deve estar rodando como serviço). " +
        "Na área de trabalho da VM, rode ./costapresenca.sh --login, ou preencha NAVEGADOR_DISPLAY no .env (ex.: :10) e reinicie o painel."
    );
  }
  loginAtivo = true;
  let context: Awaited<ReturnType<typeof launchAuthorizedContext>>;

  try {
    context = await launchAuthorizedContext(config, { blockServiceWorkers: false });
  } catch (err) {
    loginAtivo = false;
    const detalhe = err instanceof Error ? err.message : String(err);
    estadoLogin = {
      status: "erro",
      mensagem: `Não foi possível abrir o navegador: ${detalhe}`,
      atualizadoEm: new Date().toISOString()
    };
    throw new ErroAcaoSistema(estadoLogin.mensagem);
  }

  let ultimaUrl = "";
  const observarPagina = (p: import("playwright").Page) => {
    p.on("framenavigated", (frame) => {
      if (frame === p.mainFrame()) {
        const u = frame.url();
        if (u && u !== "about:blank") ultimaUrl = u;
      }
    });
  };

  for (const p of context.pages()) observarPagina(p);
  context.on("page", observarPagina);

  const page = context.pages()[0] ?? (await context.newPage());
  observarPagina(page);

  context.on("close", () => {
    loginAtivo = false;
    try {
      if (!ultimaUrl) throw new Error("sem navegacao");
      assertAllowedUrl(ultimaUrl, config.allowedHosts);
      estadoLogin = {
        status: "concluido",
        mensagem: "Sessão institucional do Power BI reconhecida e salva neste computador!",
        atualizadoEm: new Date().toISOString()
      };
      console.log("[LOGIN] Sessao institucional do Power BI salva pelo painel.");
    } catch {
      estadoLogin = {
        status: "erro",
        mensagem:
          "A janela do navegador foi fechada antes do Power BI carregar. Clique em “Entrar no Power BI” novamente e conclua o login + MFA.",
        atualizadoEm: new Date().toISOString()
      };
      console.warn(`[LOGIN] Janela fechada antes de concluir o login (ultima URL: ${ultimaUrl || "nenhuma"}).`);
    }
  });

  estadoLogin = {
    status: "aberto",
    mensagem: "Navegador aberto. Conclua o login institucional e o MFA e feche a janela do navegador quando o Power BI carregar.",
    atualizadoEm: new Date().toISOString()
  };

  page
    .goto("https://app.powerbi.com/", { waitUntil: "domcontentloaded" })
    .then(() => {
      if (!ultimaUrl && !page.isClosed()) {
        const atual = page.url();
        if (atual && atual !== "about:blank") ultimaUrl = atual;
      }
    })
    .catch((err) => {
      if (loginAtivo) {
        console.warn("[LOGIN] Aviso ao abrir app.powerbi.com:", err instanceof Error ? err.message : String(err));
      }
    });

  return obterEstadoLoginPowerBi();
}
