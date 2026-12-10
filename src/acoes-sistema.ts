import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { launchAuthorizedContext, semTela } from "./browser.js";
import { loadConfig, type AppConfig } from "./config.js";
import { lerConfiguracoes, salvarConfiguracoes } from "./configuracoes.js";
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

// ---------- Endereços dos relatórios, reconhecidos na janela de login ----------

export interface RelatorioVisitado {
  url: string;
  titulo: string;
}

/** Endereço de um relatório do Power BI sem a parte "?..." (que muda a cada visita), ou null. */
export function normalizarUrlRelatorio(url: string): string | null {
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" || u.hostname !== "app.powerbi.com") return null;
    if (!/\/reports\/[0-9a-f-]{36}/i.test(u.pathname)) return null;
    return u.origin + u.pathname.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

function semAcento(texto: string): string {
  return texto.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

/** Pelo título da aba, diz qual relatório é. */
export function tipoDoRelatorio(titulo: string): "presente" | "aprendizagem" | null {
  const t = semAcento(titulo);
  if (t.includes("presente")) return "presente";
  if (t.includes("aprendizagem")) return "aprendizagem";
  return null;
}

/**
 * Grava em config/local.json os endereços dos relatórios abertos na janela de login.
 * O relatório é reconhecido pelo título da aba; sem título reconhecível, um único
 * relatório visitado vira o Presente Estadual só se esse endereço ainda estiver vazio
 * (a coleta confere o título do relatório, então um palpite errado falha sem estragar dados).
 * Devolve os nomes dos relatórios cujo endereço mudou.
 */
export function aplicarRelatoriosVisitados(raiz: string, visitados: RelatorioVisitado[]): string[] {
  const porUrl = new Map<string, string>();
  for (const v of visitados) {
    const url = normalizarUrlRelatorio(v.url);
    if (url) porUrl.set(url, v.titulo || porUrl.get(url) || "");
  }
  if (porUrl.size === 0) return [];
  const lista = [...porUrl].map(([url, titulo]) => ({ url, titulo, tipo: tipoDoRelatorio(titulo) }));

  const { valores } = lerConfiguracoes(raiz);
  const novo = structuredClone(valores);
  const mesmo = (a: string, b: string) => (normalizarUrlRelatorio(a) ?? a) === (normalizarUrlRelatorio(b) ?? b);

  const aprendizagem = lista.find((r) => r.tipo === "aprendizagem");
  let presente = lista.find((r) => r.tipo === "presente");
  if (!presente && !valores.powerbi.presente.url) {
    const semTipo = lista.filter((r) => r.tipo === null);
    if (semTipo.length === 1) presente = semTipo[0];
  }

  const mudou: string[] = [];
  if (presente && !mesmo(presente.url, valores.powerbi.presente.url)) {
    novo.powerbi.presente.url = presente.url;
    mudou.push("Presente Estadual");
  }
  if (aprendizagem && !mesmo(aprendizagem.url, valores.powerbi.aprendizagem.url)) {
    novo.powerbi.aprendizagem.url = aprendizagem.url;
    if (!novo.powerbi.aprendizagem.nome) novo.powerbi.aprendizagem.nome = "Aprendizagem Paraná";
    mudou.push("Aprendizagem Paraná");
  }
  if (mudou.length > 0) salvarConfiguracoes(raiz, novo);
  return mudou;
}

/**
 * Abre o navegador (Edge, Chrome ou Chromium; ver browser.ts) com o perfil persistente (.auth/powerbi-profile) em
 * https://app.powerbi.com/ para o operador concluir login + MFA.
 * A sessão é gravada automaticamente quando o operador fecha a janela do navegador.
 */
export async function iniciarLoginPowerBi(raiz = process.cwd()): Promise<EstadoLoginPowerBi> {
  if (coletaFilho) {
    throw new ErroAcaoSistema("Uma atualização dos dados está rodando e usa o navegador. Espere ela terminar e tente de novo.");
  }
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
  const visitados: RelatorioVisitado[] = [];
  const observarPagina = (p: import("playwright").Page) => {
    p.on("framenavigated", (frame) => {
      if (frame === p.mainFrame()) {
        const u = frame.url();
        if (u && u !== "about:blank") ultimaUrl = u;
      }
    });
  };
  // O Power BI troca o título da aba depois de carregar: confere de tempos em tempos
  // quais relatórios estão abertos e com que título.
  // Com "Continuar conectado? Sim" a Microsoft grava o cookie ESTSAUTHPERSISTENT. Sem ele
  // a sessão morre quando a janela fecha e a coleta cai em "Escolha uma conta".
  // Só olha o nome do cookie, nunca o valor.
  // Sem ele, só há o cookie de sessão ESTSAUTH, que o navegador mantém com "Continuar de onde parei" (browser.ts).
  let sessaoPersistente = false;
  let sessaoDoNavegador = false;
  const espiarRelatorios = setInterval(() => {
    context
      .cookies(["https://login.microsoftonline.com"])
      .then((cookies) => {
        if (cookies.some((c) => c.name === "ESTSAUTHPERSISTENT")) sessaoPersistente = true;
        if (cookies.some((c) => c.name === "ESTSAUTH")) sessaoDoNavegador = true;
      })
      .catch(() => {});
    for (const p of context.pages()) {
      if (p.isClosed() || !normalizarUrlRelatorio(p.url())) continue;
      const url = p.url();
      p.title()
        .then((titulo) => {
          if (titulo) visitados.push({ url, titulo });
        })
        .catch(() => {});
    }
  }, 2000);

  for (const p of context.pages()) observarPagina(p);
  context.on("page", observarPagina);

  const page = context.pages()[0] ?? (await context.newPage());
  observarPagina(page);

  context.on("close", () => {
    loginAtivo = false;
    clearInterval(espiarRelatorios);
    if (normalizarUrlRelatorio(ultimaUrl)) visitados.push({ url: ultimaUrl, titulo: "" });
    try {
      if (!ultimaUrl) throw new Error("sem navegacao");
      assertAllowedUrl(ultimaUrl, config.allowedHosts);
      let extra = "";
      try {
        const gravados = aplicarRelatoriosVisitados(raiz, visitados);
        if (gravados.length > 0) {
          extra = ` Endereço do relatório ${gravados.join(" e ")} reconhecido e salvo nas configurações.`;
          console.log(`[LOGIN] Endereco reconhecido e salvo: ${gravados.join(", ")}.`);
        }
      } catch (err) {
        extra = " (Não foi possível salvar o endereço do relatório: " + (err instanceof Error ? err.message : String(err)) + ")";
      }
      estadoLogin = sessaoPersistente
        ? {
            status: "concluido",
            mensagem: "Sessão institucional do Power BI reconhecida e salva neste computador!" + extra,
            atualizadoEm: new Date().toISOString()
          }
        : sessaoDoNavegador
          ? {
              status: "concluido",
              mensagem:
                "Login feito! A Microsoft não ofereceu “Continuar conectado?”, então o navegador do CostaPresença vai manter a sessão por conta própria. " +
                "Clique em “Atualizar dados” para confirmar que a coleta entra sozinha." +
                extra,
              atualizadoEm: new Date().toISOString()
            }
          : {
              status: "erro",
              mensagem:
                "O login não chegou ao fim: a janela foi fechada antes de terminar a senha e o MFA. Clique em “Entrar no Power BI” e só feche quando o Power BI abrir." +
                extra,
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
    mensagem:
      "Navegador aberto. Faça o login e o MFA (se aparecer “Continuar conectado?”, escolha Sim). Espere o Power BI abrir, abra o relatório Presente Estadual e só então feche a janela.",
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

// ---------- Atualizar dados agora (coleta + consolidação + prévia) ----------

export type StatusColeta = "ocioso" | "rodando" | "concluido" | "erro";

export interface EstadoColeta {
  status: StatusColeta;
  etapa: string;
  mensagem: string;
  inicio: string | null;
  fim: string | null;
  linhas: string[];
}

const LIMITE_COLETA_MS = 25 * 60_000;
let coletaFilho: ChildProcess | null = null;
let estadoColeta: EstadoColeta = { status: "ocioso", etapa: "", mensagem: "", inicio: null, fim: null, linhas: [] };

export function obterEstadoColeta(): EstadoColeta {
  return { ...estadoColeta, linhas: [...estadoColeta.linhas] };
}

/** "[3/5] Extracao nominal..." -> "Etapa 3 de 5: Extracao nominal..." */
export function etapaDaLinha(linha: string): string | null {
  const m = /^\s*\[(\d)(?:-(\d))?\/(\d)\]\s*(.+)$/.exec(linha);
  if (!m) return null;
  const etapa = m[2] ? `${m[1]} a ${m[2]}` : m[1];
  return `Etapa ${etapa} de ${m[3]}: ${m[4]!.trim()}`;
}

export const MENSAGEM_SESSAO_EXPIRADA =
  "O Power BI pediu login de novo (a sessão não ficou guardada ou expirou). Abra ⚙️ Configurações → “Entrar no Power BI”, entre com a conta da escola e, em “Continuar conectado?”, escolha Sim. Depois clique em Atualizar dados.";

/** Resultado final mostrado no painel depois que o script termina. */
export function resultadoDaColeta(r: {
  codigo: number | null;
  erroAoIniciar?: string | undefined;
  avisos: string[];
  sessaoExpirada: boolean;
}): { status: "concluido" | "erro"; mensagem: string } {
  if (r.erroAoIniciar) return { status: "erro", mensagem: `Não foi possível iniciar a atualização: ${r.erroAoIniciar}` };
  // O script segue com os dados antigos quando a coleta falha e sai com código 0;
  // sessão expirada é o caso mais comum e precisa de ação da pessoa.
  if (r.sessaoExpirada) return { status: "erro", mensagem: MENSAGEM_SESSAO_EXPIRADA };
  if (r.codigo !== 0) {
    return {
      status: "erro",
      mensagem: `A atualização falhou${r.avisos.length ? ": " + r.avisos.slice(0, 2).join(" ") : "."} Detalhes em data/logs/coleta-painel.log.`
    };
  }
  if (r.avisos.length === 0) return { status: "concluido", mensagem: "Dados atualizados!" };
  return { status: "concluido", mensagem: `Terminou com avisos: ${r.avisos.slice(0, 2).join(" ")}` };
}

/** Comando que roda a esteira sem abrir o painel, no Windows ou no Linux. */
export function comandoColeta(raiz: string, plataforma: NodeJS.Platform): { comando: string; args: string[]; script: string } {
  if (plataforma === "win32") {
    return { comando: "cmd.exe", args: ["/d", "/c", "CostaPresenca.bat", "--coleta"], script: path.join(raiz, "CostaPresenca.bat") };
  }
  const script = path.join(raiz, "costapresenca.sh");
  return { comando: "/bin/bash", args: [script, "--coleta"], script };
}

/**
 * Roda a esteira (coleta no Power BI -> consolidação -> prévia) em segundo plano,
 * pelo mesmo script do agendamento. Não envia mensagens.
 */
export async function iniciarColetaAgora(raiz = process.cwd(), plataforma: NodeJS.Platform = process.platform): Promise<EstadoColeta> {
  if (coletaFilho) throw new ErroAcaoSistema("A atualização já está rodando. Acompanhe o andamento aqui no painel.");
  if (loginAtivo) {
    throw new ErroAcaoSistema("A janela de login do Power BI está aberta. Feche-a antes de atualizar os dados.");
  }
  if (!lerConfiguracoes(raiz).valores.powerbi.presente.url) {
    throw new ErroAcaoSistema(
      "Falta o endereço do relatório Presente Estadual. Clique em “Entrar no Power BI”, abra o relatório e feche a janela (o painel pega o endereço), ou cole em ⚙️ Configurações."
    );
  }
  const config = await carregarConfigParaLogin(raiz);
  if (!fs.existsSync(path.resolve(raiz, config.profileDirectory))) {
    throw new ErroAcaoSistema("Falta fazer o login no Power BI neste computador: clique em “Entrar no Power BI” primeiro.");
  }
  const { comando, args, script } = comandoColeta(raiz, plataforma);
  if (!fs.existsSync(script)) throw new ErroAcaoSistema(`Arquivo não encontrado: ${script}`);

  const pastaLogs = path.join(raiz, "data", "logs");
  fs.mkdirSync(pastaLogs, { recursive: true });
  const log = fs.createWriteStream(path.join(pastaLogs, "coleta-painel.log"), { flags: "a" });
  log.write(`\n===== ${new Date().toISOString()} atualização pelo painel =====\n`);

  const filho = spawn(comando, args, { cwd: raiz, env: process.env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  coletaFilho = filho;
  estadoColeta = {
    status: "rodando",
    etapa: "Preparando...",
    mensagem: "Buscando os dados mais recentes no Power BI. Leva alguns minutos.",
    inicio: new Date().toISOString(),
    fim: null,
    linhas: []
  };
  let avisos: string[] = [];
  let sessaoExpirada = false;
  let resto = "";
  const lerSaida = (parte: Buffer) => {
    log.write(parte);
    const texto = resto + parte.toString("utf8");
    const linhas = texto.split(/\r?\n/);
    resto = linhas.pop() ?? "";
    for (const bruta of linhas) {
      const linha = bruta.trim();
      if (!linha) continue;
      const etapa = etapaDaLinha(linha);
      if (etapa) estadoColeta.etapa = etapa;
      if (/SessaoExpiradaError/.test(linha)) sessaoExpirada = true;
      if (/^\[(AVISO|ERRO)\]/.test(linha)) avisos.push(linha.replace(/^\[(AVISO|ERRO)\]\s*/, ""));
      estadoColeta.linhas = [...estadoColeta.linhas, linha].slice(-12);
    }
  };
  filho.stdout?.on("data", lerSaida);
  filho.stderr?.on("data", lerSaida);

  const limite = setTimeout(() => {
    avisos = ["A atualização passou de 25 minutos e foi interrompida.", ...avisos];
    filho.kill();
  }, LIMITE_COLETA_MS);

  const terminar = (codigo: number | null, erro?: Error) => {
    clearTimeout(limite);
    coletaFilho = null;
    log.end(`\n===== fim (código ${codigo ?? "?"}) =====\n`);
    const r = resultadoDaColeta({ codigo, erroAoIniciar: erro?.message, avisos, sessaoExpirada });
    estadoColeta = {
      ...estadoColeta,
      status: r.status,
      etapa: r.status === "concluido" ? "Concluída" : "Não concluída",
      fim: new Date().toISOString(),
      mensagem: r.mensagem
    };
    console.log(`[COLETA] Atualizacao pelo painel terminou: ${estadoColeta.status}.`);
  };
  filho.on("error", (err) => terminar(null, err));
  filho.on("close", (codigo) => {
    if (coletaFilho === filho) terminar(codigo);
  });
  console.log("[COLETA] Atualizacao iniciada pelo painel.");
  return obterEstadoColeta();
}

// ---------- Começar o login do zero ----------

/**
 * Guarda o perfil do navegador atual como "<perfil>-antigo" e deixa o próximo login
 * começar limpo. Serve quando a Microsoft deixou de perguntar "Continuar conectado?"
 * (a escolha anterior fica salva no perfil) ou quando a sessão ficou presa numa conta.
 * Mantém só a cópia mais recente, para não acumular perfis.
 */
export async function limparSessaoPowerBi(raiz = process.cwd()): Promise<{ limpo: boolean; mensagem: string }> {
  if (loginAtivo) throw new ErroAcaoSistema("Feche antes a janela de login do Power BI.");
  if (coletaFilho) throw new ErroAcaoSistema("Espere a atualização dos dados terminar.");
  const config = await carregarConfigParaLogin(raiz);
  const perfil = path.resolve(raiz, config.profileDirectory);
  if (!fs.existsSync(perfil)) {
    return { limpo: false, mensagem: "Não havia login salvo. Clique em “Entrar no Power BI”." };
  }
  const antigo = `${perfil}-antigo`;
  try {
    fs.rmSync(antigo, { recursive: true, force: true });
    fs.renameSync(perfil, antigo);
  } catch (err) {
    const codigo = (err as { code?: unknown })?.code;
    if (codigo === "EBUSY" || codigo === "EPERM" || codigo === "EACCES") {
      throw new ErroAcaoSistema(
        "O navegador do CostaPresença ainda está aberto usando o login salvo. Feche todas as janelas dele e tente de novo."
      );
    }
    throw new ErroAcaoSistema(`Não foi possível apagar o login salvo: ${err instanceof Error ? err.message : String(err)}`);
  }
  estadoLogin = { status: "ocioso", mensagem: "", atualizadoEm: new Date().toISOString() };
  return {
    limpo: true,
    mensagem: "Login apagado. Clique em “Entrar no Power BI” e, quando perguntar “Continuar conectado?”, escolha Sim."
  };
}
