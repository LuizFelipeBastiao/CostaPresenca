import fs from "node:fs";
import path from "node:path";
import { mkdir } from "node:fs/promises";
import { chromium, type BrowserContext } from "playwright";
import type { AppConfig } from "./config.js";
import { carregarEnv } from "./notificacoes/config.js";

/**
 * Navegadores que a coleta sabe abrir. "chromium" é o Chromium que o próprio
 * Playwright baixa (`npx playwright install chromium`); os outros são os
 * navegadores instalados no sistema.
 */
export const NAVEGADORES = ["msedge", "chrome", "chromium"] as const;
export type Navegador = (typeof NAVEGADORES)[number];

export const NOME_NAVEGADOR: Record<Navegador, string> = {
  msedge: "Microsoft Edge",
  chrome: "Google Chrome",
  chromium: "Chromium"
};

/** Arquivo, ao lado do perfil, que guarda qual navegador abriu da última vez. */
export function arquivoUltimoNavegador(profileDirectory: string): string {
  return path.join(path.dirname(path.resolve(profileDirectory)), "navegador-usado.txt");
}

function ehNavegador(valor: string): valor is Navegador {
  return (NAVEGADORES as readonly string[]).includes(valor);
}

/**
 * Decide a ordem de tentativa a partir de NAVEGADOR (.env).
 * - vazio ou "auto": o último que funcionou, depois Edge, Chrome e Chromium;
 * - um nome ("chrome"): só esse;
 * - uma lista ("chrome,chromium"): nessa ordem.
 * Começar pelo último que funcionou importa: o perfil (.auth/powerbi-profile) é
 * um só, e trocar de navegador pode exigir login + MFA de novo.
 */
export function ordemNavegadores(preferencia: string | undefined, ultimo: string | null): Navegador[] {
  const texto = (preferencia ?? "").trim().toLowerCase();
  if (texto && texto !== "auto") {
    const pedidos = texto
      .split(/[\s,;]+/)
      .map((n) => (n === "edge" ? "msedge" : n === "google-chrome" ? "chrome" : n))
      .filter(Boolean);
    const invalidos = pedidos.filter((n) => !ehNavegador(n));
    if (invalidos.length > 0) {
      throw new Error(
        `NAVEGADOR inválido no .env: "${invalidos.join(", ")}". Use auto, msedge, chrome ou chromium (ou uma lista, ex.: chrome,chromium).`
      );
    }
    return [...new Set(pedidos as Navegador[])];
  }
  const ordem: Navegador[] = [];
  const anterior = (ultimo ?? "").trim();
  if (ehNavegador(anterior)) ordem.push(anterior);
  for (const n of NAVEGADORES) if (!ordem.includes(n)) ordem.push(n);
  return ordem;
}

/** Erro de "este navegador não está instalado": aí vale tentar o próximo. */
export function erroNavegadorAusente(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /executable doesn't exist|is not found at|distribution '.*' is not found|not installed|no such file or directory|ENOENT|install (?:msedge|chrome|chromium)/i.test(
    msg
  );
}

function lerUltimo(profileDirectory: string): string | null {
  try {
    return fs.readFileSync(arquivoUltimoNavegador(profileDirectory), "utf8").trim() || null;
  } catch {
    return null;
  }
}

function gravarUltimo(profileDirectory: string, navegador: Navegador): void {
  try {
    fs.writeFileSync(arquivoUltimoNavegador(profileDirectory), `${navegador}\n`, "utf8");
  } catch {
    // Só uma preferência; não impede a coleta.
  }
}

function ambienteDoNavegador(): Record<string, string> | undefined {
  // NAVEGADOR_DISPLAY (Linux): em qual tela abrir a janela, ex.: ":10" da sessão
  // xrdp. Útil quando o painel roda como serviço, sem tela própria.
  // Só vale quando esta execução não tem tela: a coleta sob xvfb-run usa a dela.
  const tela = process.env.NAVEGADOR_DISPLAY?.trim();
  if (process.platform === "win32" || !tela) return undefined;
  if (process.env.DISPLAY?.trim() || process.env.WAYLAND_DISPLAY?.trim()) return undefined;
  const env: Record<string, string> = {};
  for (const [chave, valor] of Object.entries(process.env)) if (valor !== undefined) env[chave] = valor;
  env.DISPLAY = tela;
  return env;
}

/**
 * Liga "Continuar de onde parei" no perfil do navegador (preferência session.restore_on_startup = 1).
 * Com ela, o próprio navegador mantém os cookies de sessão entre uma abertura e outra, cifrados
 * dentro do perfil como os demais. Isso importa quando a Microsoft não oferece "Continuar
 * conectado?": sem a opção, a sessão some ao fechar e a coleta cai em "Escolha uma conta".
 * Devolve true se precisou mudar o arquivo.
 */
export function manterSessaoAoReabrir(profileDirectory: string): boolean {
  const pasta = path.join(path.resolve(profileDirectory), "Default");
  const arquivo = path.join(pasta, "Preferences");
  let prefs: Record<string, unknown> = {};
  try {
    prefs = JSON.parse(fs.readFileSync(arquivo, "utf8")) as Record<string, unknown>;
  } catch {
    // Perfil novo (ou arquivo ilegível): começa só com esta preferência.
  }
  const sessao = (prefs.session && typeof prefs.session === "object" ? prefs.session : {}) as Record<string, unknown>;
  if (sessao.restore_on_startup === 1) return false;
  prefs.session = { ...sessao, restore_on_startup: 1 };
  fs.mkdirSync(pasta, { recursive: true });
  fs.writeFileSync(arquivo, JSON.stringify(prefs), "utf8");
  return true;
}

/** No Linux, sem tela nenhuma o navegador com janela nem abre. */
export function semTela(env: NodeJS.ProcessEnv = process.env, plataforma: NodeJS.Platform = process.platform): boolean {
  if (plataforma === "win32" || plataforma === "darwin") return false;
  return !env.NAVEGADOR_DISPLAY?.trim() && !env.DISPLAY?.trim() && !env.WAYLAND_DISPLAY?.trim();
}

export async function launchAuthorizedContext(
  config: AppConfig,
  options: { blockServiceWorkers?: boolean } = {}
): Promise<BrowserContext> {
  carregarEnv();
  const profile = path.resolve(config.profileDirectory);
  await mkdir(profile, { recursive: true });

  if (semTela()) {
    throw new Error(
      "Não há tela para abrir o navegador. No Linux rode pelo ./costapresenca.sh (ele usa o xvfb-run sozinho) ou preencha NAVEGADOR_DISPLAY no .env."
    );
  }

  try {
    manterSessaoAoReabrir(profile);
  } catch (err) {
    console.warn("[NAVEGADOR] Nao foi possivel ligar 'Continuar de onde parei':", err instanceof Error ? err.message : String(err));
  }

  const ordem = ordemNavegadores(process.env.NAVEGADOR, lerUltimo(profile));
  const args = ["--start-maximized"];
  // Sem isto, no Linux os cookies ficam cifrados com o chaveiro da sessão gráfica,
  // e a coleta agendada (sem chaveiro, sob xvfb) não enxergaria o login feito na tela.
  if (process.platform === "linux") args.push("--password-store=basic");
  const env = ambienteDoNavegador();

  const falhas: string[] = [];
  for (const navegador of ordem) {
    try {
      const context = await chromium.launchPersistentContext(profile, {
        headless: false,
        ...(navegador === "chromium" ? {} : { channel: navegador }),
        viewport: null,
        acceptDownloads: false,
        serviceWorkers: options.blockServiceWorkers ? "block" : "allow",
        locale: "pt-BR",
        args,
        ...(env ? { env } : {})
      });
      if (falhas.length > 0) console.warn(`[NAVEGADOR] Usando ${NOME_NAVEGADOR[navegador]} (${falhas.join("; ")}).`);
      else console.log(`[NAVEGADOR] Usando ${NOME_NAVEGADOR[navegador]}.`);
      gravarUltimo(profile, navegador);
      await context.grantPermissions(["clipboard-read", "clipboard-write"], {
        origin: "https://app.powerbi.com"
      });
      return context;
    } catch (err) {
      // Outro erro (perfil já aberto, tela recusada...): trocar de navegador não resolve.
      if (!erroNavegadorAusente(err)) throw err;
      falhas.push(`${NOME_NAVEGADOR[navegador]} não instalado`);
    }
  }
  throw new Error(
    `Nenhum navegador disponível (${falhas.join("; ")}). Instale um: \`npx playwright install chromium\` ` +
      "(ou msedge/chrome), ou ajuste NAVEGADOR no .env."
  );
}
