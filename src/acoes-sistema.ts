import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { launchAuthorizedContext } from "./browser.js";
import { loadConfig, type AppConfig } from "./config.js";
import { assertAllowedUrl } from "./safety.js";

const execFileAsync = promisify(execFile);

export const NOME_TAREFA_DIARIA = "CostaPresenca_ColetaDiaria";

export class ErroAcaoSistema extends Error {}

export type ExecFn = (
  comando: string,
  args: string[]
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

async function executarPadrao(comando: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  const { stdout, stderr } = await execFileAsync(comando, args, {
    windowsHide: true,
    timeout: 15_000,
    maxBuffer: 1024 * 1024
  });
  return { stdout: String(stdout ?? ""), stderr: String(stderr ?? "") };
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
  if (plataforma !== "win32") {
    return {
      suportado: false,
      ativo: false,
      horario: null,
      comando: null,
      desatualizado: false,
      tarefa: NOME_TAREFA_DIARIA
    };
  }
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
  if (plataforma !== "win32") {
    throw new ErroAcaoSistema("O agendamento automático pelo painel só está disponível no Windows.");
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
  if (plataforma !== "win32") {
    throw new ErroAcaoSistema("O agendamento automático pelo painel só está disponível no Windows.");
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
 * Abre o Microsoft Edge com o perfil persistente (.auth/powerbi-profile) em
 * https://app.powerbi.com/ para o operador concluir login + MFA.
 * A sessão é gravada automaticamente quando o operador fecha a janela do Edge.
 */
export async function iniciarLoginPowerBi(raiz = process.cwd()): Promise<EstadoLoginPowerBi> {
  if (loginAtivo) {
    throw new ErroAcaoSistema(
      "A janela de login do Power BI já está aberta no Edge. Conclua o login + MFA e feche a janela do navegador."
    );
  }

  const config = await carregarConfigParaLogin(raiz);
  loginAtivo = true;
  let context: Awaited<ReturnType<typeof launchAuthorizedContext>>;

  try {
    context = await launchAuthorizedContext(config, { blockServiceWorkers: false });
  } catch (err) {
    loginAtivo = false;
    const detalhe = err instanceof Error ? err.message : String(err);
    estadoLogin = {
      status: "erro",
      mensagem: `Não foi possível abrir o Microsoft Edge: ${detalhe}`,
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
          "A janela do Edge foi fechada antes do Power BI carregar. Clique em “Entrar no Power BI” novamente e conclua o login + MFA.",
        atualizadoEm: new Date().toISOString()
      };
      console.warn(`[LOGIN] Janela fechada antes de concluir o login (ultima URL: ${ultimaUrl || "nenhuma"}).`);
    }
  });

  estadoLogin = {
    status: "aberto",
    mensagem: "Microsoft Edge aberto. Conclua o login institucional e o MFA e feche a janela do Edge quando o Power BI carregar.",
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
