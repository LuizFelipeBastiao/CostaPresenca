import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { carregarConfigNotificacoes, carregarEnv, type NotificacoesConfig } from "./notificacoes/config.js";
import { carregarContatos } from "./notificacoes/fontes.js";
import { localizarCsvMaisRecente, paraCsv } from "./notificacoes/csv.js";
import { HistoricoEnvios, hashDestino, type StatusEnvio } from "./notificacoes/historico.js";
import { planejar, type Plano } from "./notificacoes/planejar.js";
import { lerPresencaArquivo, type AlunoFrequencia } from "./notificacoes/presenca.js";
import { semanaDeReferencia } from "./notificacoes/regras.js";
import { criarSender } from "./notificacoes/senders/index.js";
import { emailValido, mascararEmail, mascararTelefone, normalizarTelefone } from "./notificacoes/contatos.js";
import { identificarCasosOrgaosCompetentes, gerarHtmlNotificacaoConselhoTutelar } from "./notificacoes/orgaos.js";
import { consolidateMetrics } from "./consolidate.js";
import { gerarBilhetes, resumoCadastros } from "./cadastro/cli.js";
import { consultarNgrok, ErroConfiguracao, lerConfiguracoes, lerWhatsapp, revelarWhatsapp, salvarConfiguracoes, salvarWhatsapp } from "./configuracoes.js";
import {
  ARQUIVO_CONTA_PADRAO,
  COOKIE_SESSAO,
  ContaPainel,
  ErroConta,
  LimiteTentativas,
  Sessoes,
  cookieSessao,
  SENHA_PADRAO,
  USUARIO_PADRAO,
  ipCliente,
  lerCookies,
  pedidoDeFora
} from "./painel/auth.js";
import {
  ErroAcaoSistema,
  agendarTarefaDiaria,
  consultarAgendamentoDiario,
  iniciarColetaAgora,
  iniciarLoginPowerBi,
  limparSessaoPowerBi,
  obterEstadoColeta,
  obterEstadoLoginPowerBi,
  removerAgendamentoDiario
} from "./acoes-sistema.js";

const PORTA = Number(process.env.PORT || 3000);

carregarEnv();

const sessoes = new Sessoes();
const limiteLogin = new LimiteTentativas();
let contaCache: ContaPainel | null = null;

/**
 * A conta do painel. Enquanto não existe, é criada com PAINEL_USUARIO/PAINEL_SENHA
 * do .env ou, se estiverem vazios, com o acesso padrão (Admin / senha padrão).
 */
function obterConta(): ContaPainel {
  if (contaCache?.configurada) return contaCache;
  const arquivo = process.env.PAINEL_CONTA_ARQUIVO || ARQUIVO_CONTA_PADRAO;
  try {
    contaCache = ContaPainel.carregar(arquivo, {
      usuario: process.env.PAINEL_USUARIO?.trim() || USUARIO_PADRAO,
      senha: process.env.PAINEL_SENHA || SENHA_PADRAO
    });
  } catch (err) {
    if (!(err instanceof ErroConta)) throw err;
    console.error(`[LOGIN] PAINEL_USUARIO/PAINEL_SENHA do .env não servem: ${err.message}`);
    contaCache = ContaPainel.carregar(arquivo);
  }
  if (contaCache.configurada) console.log(`[LOGIN] Conta do painel pronta (usuário ${contaCache.usuario}).`);
  return contaCache;
}

function obterCaminhoCsvPresenca(config: NotificacoesConfig): string {
  const dir = path.resolve(config.dataDirectory, config.fontePresenca);
  const arquivo = localizarCsvMaisRecente(dir, config.fontePresenca);
  if (!arquivo) throw new Error(`Nenhum CSV de presença em ${dir}.`);
  return arquivo;
}

/** Casos para a ficha do Conselho Tutelar, ou null quando ainda não há coleta de presença. */
function casosConselhoTutelar(config: NotificacoesConfig) {
  const dir = path.resolve(config.dataDirectory, config.fontePresenca);
  if (!localizarCsvMaisRecente(dir, config.fontePresenca)) return null;
  const { alunos, contatos } = processarPlanoAtual(config);
  return identificarCasosOrgaosCompetentes(alunos, contatos, config.regras.presencaGeralCriticaAbaixoDe);
}

function escaparHtml(texto: string): string {
  return texto.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

/** Página simples de aviso, no lugar de um erro técnico, para abas abertas em separado. */
function paginaAviso(titulo: string, texto: string): string {
  return `<!doctype html>
<html lang="pt-BR">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escaparHtml(titulo)} | CostaPresença</title></head>
<body style="font-family: 'Segoe UI', system-ui, sans-serif; background: #f8fafc; color: #0f172a; display: flex; min-height: 100vh; align-items: center; justify-content: center; padding: 20px; margin: 0;">
  <div style="background: #fff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 32px; max-width: 520px; box-shadow: 0 10px 15px -3px rgb(0 0 0 / 0.08);">
    <h1 style="font-size: 20px; margin: 0 0 10px;">ℹ️ ${escaparHtml(titulo)}</h1>
    <p style="font-size: 15px; line-height: 1.5; color: #334155; margin: 0 0 20px;">${escaparHtml(texto)}</p>
    <a href="/" style="display: inline-block; background: #1e40af; color: #fff; text-decoration: none; padding: 9px 16px; border-radius: 6px; font-weight: 600; font-size: 14px;">← Voltar ao painel</a>
  </div>
</body>
</html>`;
}

function processarPlanoAtual(config: NotificacoesConfig) {
  const arquivoCsv = obterCaminhoCsvPresenca(config);
  const mtime = fs.statSync(arquivoCsv).mtime;
  const semana = semanaDeReferencia(mtime, config.regras.semanaReferencia);
  const alunos = lerPresencaArquivo(arquivoCsv);
  const { contatos, avisos, origem } = carregarContatos(config);
  const historico = HistoricoEnvios.carregar(config.saidaDirectory);
  const plano = planejar(alunos, contatos, config, semana, config.canal, historico);
  return { plano, semana, arquivoCsv, mtime, alunos, contatos, avisos, origem, historico };
}

function responderJson(res: http.ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

function redirecionar(res: http.ServerResponse, destino: string) {
  res.writeHead(302, { Location: destino });
  res.end();
}

function responderHtml(res: http.ServerResponse, status: number, html: string) {
  res.writeHead(status, { "Content-Type": "text/html; charset=utf-8" });
  res.end(html);
}

function lerBodyJson(req: http.IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (err) {
        reject(err);
      }
    });
  });
}

const NOMES_LOCAIS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/**
 * As configurações só podem ser lidas e alteradas no próprio computador do
 * CostaPresença: o painel escuta em todas as interfaces e não tem login.
 * Exige conexão de loopback, Host local (contra DNS rebinding), Origin igual
 * ao próprio painel e um cabeçalho próprio (que outro site não consegue
 * mandar sem preflight, e o preflight não libera esse cabeçalho).
 */
function pedidoDoProprioComputador(req: http.IncomingMessage): string | null {
  // O proxy reverso e o túnel rodam na própria VM e chegam por loopback; quem passou
  // por eles vem de fora e traz algum cabeçalho de proxy.
  if (pedidoDeFora(req)) {
    return "As configurações só podem ser vistas e alteradas no computador onde o CostaPresença está instalado.";
  }
  const host = String(req.headers.host ?? "");
  let nomeHost = "";
  try {
    nomeHost = new URL(`http://${host}`).hostname;
  } catch {}
  if (!NOMES_LOCAIS.has(nomeHost)) return "Endereço não permitido. Abra o painel por http://localhost.";
  const origem = req.headers.origin;
  if (origem !== undefined && origem !== `http://${host}`) return "Pedido de outro site recusado.";
  if (req.headers["x-costapresenca"] !== "painel") return "Pedido recusado.";
  return null;
}

function lerCorpoLimitado(req: http.IncomingMessage, limite = 64 * 1024): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let tamanho = 0;
    const partes: Buffer[] = [];
    req.on("data", (parte: Buffer) => {
      tamanho += parte.length;
      if (tamanho > limite) {
        reject(new ErroConfiguracao("Dados grandes demais."));
        req.destroy();
        return;
      }
      partes.push(parte);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(partes).toString("utf8") || "{}"));
      } catch {
        reject(new ErroConfiguracao("Dados inválidos."));
      }
    });
    req.on("error", reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host}`);
  const pathname = url.pathname;
  const method = req.method || "GET";

  // Sem CORS: o painel só conversa com ele mesmo. Com "Access-Control-Allow-Origin: *"
  // qualquer site aberto no navegador da secretaria podia ler os dados dos alunos e
  // disparar avisos. O navegador manda Origin em todo POST entre sites (até nos que
  // não passam por preflight), então um Origin diferente do próprio painel é recusado.
  if (method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }
  const origem = req.headers.origin;
  if (method === "POST" && origem !== undefined && origem !== `http://${req.headers.host}` && origem !== `https://${req.headers.host}`) {
    responderJson(res, 403, { erro: "Pedido de outro site recusado." });
    return;
  }

  // Dados pessoais: nada em cache, nada dentro de iframe de outro site.
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "same-origin");

  try {
    carregarEnv(".env", true);

    // Login: tudo, menos a tela de login, exige sessão.
    const conta = obterConta();
    const token = lerCookies(req).get(COOKIE_SESSAO);

    // Logo da escola: público (aparece também na tela de login).
    if (pathname === "/logo-escola.webp" && method === "GET") {
      try {
        const imagem = fs.readFileSync(path.resolve("assets", "logo-escola.webp"));
        res.writeHead(200, { "Content-Type": "image/webp", "Cache-Control": "public, max-age=86400" });
        res.end(imagem);
      } catch {
        res.writeHead(404);
        res.end();
      }
      return;
    }

    if (pathname === "/login" && method === "GET") {
      if (sessoes.validar(token)) return redirecionar(res, "/");
      return responderHtml(res, 200, gerarHtmlLogin(conta.configurada));
    }

    if (pathname === "/api/login" && method === "POST") {
      const ip = ipCliente(req);
      const espera = limiteLogin.bloqueado(ip);
      if (espera > 0) {
        return responderJson(res, 429, { erro: `Muitas tentativas erradas. Tente de novo em ${Math.ceil(espera / 60)} minuto(s).` });
      }
      const body = await lerCorpoLimitado(req, 4096).catch(() => ({}));
      const { usuario, senha } = (body ?? {}) as { usuario?: unknown; senha?: unknown };
      if (!conta.configurada) {
        return responderJson(res, 503, { erro: "O acesso ao painel ainda não foi criado: preencha PAINEL_USUARIO e PAINEL_SENHA no arquivo .env." });
      }
      if (!conta.autenticar(usuario, senha)) {
        limiteLogin.registrarFalha(ip);
        console.warn(`[LOGIN] Tentativa errada de ${ip}.`);
        return responderJson(res, 401, { erro: "Usuário ou senha incorretos." });
      }
      limiteLogin.limpar(ip);
      if (conta.usaSenhaPadrao && pedidoDeFora(req)) {
        console.warn(`[LOGIN] Entrada de ${ip} recusada: a conta ainda usa a senha padrão.`);
        return responderJson(res, 403, {
          erro: "Por segurança, a senha padrão só funciona no computador do CostaPresença. Entre por lá, troque a senha em ⚙️ Configurações e depois use a nova senha aqui."
        });
      }
      sessoes.encerrar(token);
      const novo = sessoes.criar(conta.usuario!);
      res.setHeader("Set-Cookie", cookieSessao(req, novo, Math.floor(sessoes.duracaoMaximaMs / 1000)));
      console.log(`[LOGIN] Entrada de ${conta.usuario} a partir de ${ip}.`);
      return responderJson(res, 200, { sucesso: true });
    }

    const usuarioLogado = sessoes.validar(token);
    if (!usuarioLogado) {
      if (pathname.startsWith("/api/")) return responderJson(res, 401, { erro: "Sessão expirada. Entre de novo." });
      return redirecionar(res, "/login");
    }

    if (pathname === "/api/logout" && method === "POST") {
      sessoes.encerrar(token);
      res.setHeader("Set-Cookie", cookieSessao(req, "", 0));
      return responderJson(res, 200, { sucesso: true });
    }

    // Conta do painel: qualquer pessoa logada pode trocar, sabendo a senha atual.
    if (pathname === "/api/conta" && method === "GET") {
      return responderJson(res, 200, {
        usuario: conta.usuario,
        atualizadoEm: conta.atualizadoEm,
        senhaPadrao: conta.usaSenhaPadrao,
        senhaInicialNoEnv: Boolean(process.env.PAINEL_SENHA) && process.env.PAINEL_SENHA !== SENHA_PADRAO
      });
    }

    if (pathname === "/api/conta" && method === "POST") {
      if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) {
        return responderJson(res, 415, { erro: "Formato não suportado." });
      }
      const ip = ipCliente(req);
      const espera = limiteLogin.bloqueado(ip);
      if (espera > 0) {
        return responderJson(res, 429, { erro: `Muitas tentativas erradas. Tente de novo em ${Math.ceil(espera / 60)} minuto(s).` });
      }
      try {
        const body = (await lerCorpoLimitado(req, 4096)) as { senhaAtual?: unknown; usuario?: unknown; novaSenha?: unknown };
        conta.alterar(body.senhaAtual, body.usuario, body.novaSenha);
      } catch (err) {
        if (err instanceof ErroConta || err instanceof ErroConfiguracao) {
          if (err.message.startsWith("A senha atual")) limiteLogin.registrarFalha(ip);
          return responderJson(res, 400, { erro: err.message });
        }
        throw err;
      }
      sessoes.encerrarOutras(token, conta.usuario!);
      console.log(`[LOGIN] Conta do painel alterada por ${usuarioLogado} (agora: ${conta.usuario}).`);
      return responderJson(res, 200, { sucesso: true, usuario: conta.usuario });
    }

    // Configurações: tratadas antes de carregar o notificacoes.json, para que um
    // arquivo com erro possa ser corrigido pelo próprio painel.
    if (pathname === "/api/configuracoes" && (method === "GET" || method === "POST")) {
      const recusa = pedidoDoProprioComputador(req);
      if (recusa) return responderJson(res, 403, { erro: recusa });
      try {
        if (method === "GET") return responderJson(res, 200, lerConfiguracoes(process.cwd()));
        if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) {
          return responderJson(res, 415, { erro: "Formato não suportado." });
        }
        const r = salvarConfiguracoes(process.cwd(), await lerCorpoLimitado(req));
        console.log(`[CONFIGURACOES] Salvas pelo painel: ${r.alterados.join(", ") || "nenhuma mudança"}.`);
        return responderJson(res, 200, { sucesso: true, ...r });
      } catch (err) {
        if (err instanceof ErroConfiguracao) return responderJson(res, 400, { erro: err.message });
        throw err;
      }
    }

    // Dados da API do WhatsApp no .env: só no próprio computador, como as outras configurações.
    // Os segredos nunca voltam ao navegador (só "preenchido"); campo em branco mantém o valor.
    if (pathname === "/api/configuracoes/whatsapp" && (method === "GET" || method === "POST")) {
      const recusa = pedidoDoProprioComputador(req);
      if (recusa) return responderJson(res, 403, { erro: recusa });
      try {
        if (method === "GET") {
          return responderJson(res, 200, { campos: lerWhatsapp(process.cwd()), ngrok: await consultarNgrok(process.cwd()) });
        }
        if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) {
          return responderJson(res, 415, { erro: "Formato não suportado." });
        }
        const r = salvarWhatsapp(process.cwd(), await lerCorpoLimitado(req));
        console.log(`[CONFIGURACOES] WhatsApp salvo pelo painel: ${r.alterados.join(", ") || "nenhuma mudança"}.`);
        return responderJson(res, 200, { sucesso: true, ...r, campos: lerWhatsapp(process.cwd()) });
      } catch (err) {
        if (err instanceof ErroConfiguracao) return responderJson(res, 400, { erro: err.message });
        throw err;
      }
    }

    // 👁️ do card WhatsApp: devolve um valor salvo, só para quem está no próprio computador.
    if (pathname === "/api/configuracoes/whatsapp/revelar" && method === "POST") {
      const recusa = pedidoDoProprioComputador(req);
      if (recusa) return responderJson(res, 403, { erro: recusa });
      try {
        const corpo = (await lerCorpoLimitado(req)) as { campo?: unknown } | null;
        return responderJson(res, 200, { valor: revelarWhatsapp(process.cwd(), corpo?.campo) });
      } catch (err) {
        if (err instanceof ErroConfiguracao) return responderJson(res, 400, { erro: err.message });
        throw err;
      }
    }

    // Atualizar dados agora: roda a mesma esteira do agendamento (coleta -> consolidação -> prévia),
    // sem enviar nada. Liberado para quem está logado no painel, também pelo link público,
    // porque a secretaria precisa atualizar sem estar na VM; o cabeçalho barra pedidos de outros sites.
    if (pathname === "/api/sistema/coleta" && method === "GET") {
      return responderJson(res, 200, { coleta: obterEstadoColeta() });
    }

    if (pathname === "/api/sistema/coleta" && method === "POST") {
      if (req.headers["x-costapresenca"] !== "painel") return responderJson(res, 403, { erro: "Pedido recusado." });
      try {
        const coleta = await iniciarColetaAgora(process.cwd());
        return responderJson(res, 200, { sucesso: true, coleta });
      } catch (err) {
        if (err instanceof ErroAcaoSistema || err instanceof ErroConfiguracao) return responderJson(res, 400, { erro: err.message });
        throw err;
      }
    }

    // Ações deste computador (login institucional do Power BI e agendamento: schtasks no Windows, crontab no Linux):
    // também restritas ao próprio computador (loopback + cabeçalho do painel).
    if (pathname === "/api/sistema/estado" && method === "GET") {
      const recusa = pedidoDoProprioComputador(req);
      if (recusa) return responderJson(res, 403, { erro: recusa });
      return responderJson(res, 200, {
        loginPowerBi: obterEstadoLoginPowerBi(),
        agendamento: await consultarAgendamentoDiario()
      });
    }

    if (pathname === "/api/sistema/login-powerbi" && method === "POST") {
      const recusa = pedidoDoProprioComputador(req);
      if (recusa) return responderJson(res, 403, { erro: recusa });
      try {
        const loginPowerBi = await iniciarLoginPowerBi(process.cwd());
        return responderJson(res, 200, { sucesso: true, loginPowerBi });
      } catch (err) {
        if (err instanceof ErroAcaoSistema) return responderJson(res, 400, { erro: err.message });
        throw err;
      }
    }

    if (pathname === "/api/sistema/limpar-sessao" && method === "POST") {
      const recusa = pedidoDoProprioComputador(req);
      if (recusa) return responderJson(res, 403, { erro: recusa });
      try {
        const r = await limparSessaoPowerBi(process.cwd());
        console.log(`[LOGIN] Login salvo do Power BI ${r.limpo ? "apagado pelo painel" : "nao existia"}.`);
        return responderJson(res, 200, { sucesso: true, ...r });
      } catch (err) {
        if (err instanceof ErroAcaoSistema) return responderJson(res, 400, { erro: err.message });
        throw err;
      }
    }

    if (pathname === "/api/sistema/agendamento" && method === "POST") {
      const recusa = pedidoDoProprioComputador(req);
      if (recusa) return responderJson(res, 403, { erro: recusa });
      try {
        if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) {
          return responderJson(res, 415, { erro: "Formato não suportado." });
        }
        const corpo = (await lerCorpoLimitado(req)) as Record<string, unknown>;
        const agendamento = await agendarTarefaDiaria(corpo.horario, process.cwd());
        console.log(`[AGENDAMENTO] Tarefa ${agendamento.tarefa} agendada para as ${agendamento.horario}.`);
        return responderJson(res, 200, {
          sucesso: true,
          agendamento,
          mensagem: `Coleta diária agendada para as ${agendamento.horario}!`
        });
      } catch (err) {
        if (err instanceof ErroAcaoSistema || err instanceof ErroConfiguracao) {
          return responderJson(res, 400, { erro: err.message });
        }
        throw err;
      }
    }

    if (pathname === "/api/sistema/agendamento/remover" && method === "POST") {
      const recusa = pedidoDoProprioComputador(req);
      if (recusa) return responderJson(res, 403, { erro: recusa });
      try {
        const r = await removerAgendamentoDiario();
        console.log(`[AGENDAMENTO] Tarefa ${r.tarefa} ${r.removido ? "removida" : "nao existia"}.`);
        return responderJson(res, 200, {
          sucesso: true,
          ...r,
          mensagem: r.removido ? "Coleta diária automática desativada." : "Nenhuma tarefa agendada estava ativa."
        });
      } catch (err) {
        if (err instanceof ErroAcaoSistema) return responderJson(res, 400, { erro: err.message });
        throw err;
      }
    }

    const config = await carregarConfigNotificacoes();

    // 1. Status Geral do Sistema
    if (pathname === "/api/status" && method === "GET") {
      let dadosPresentes = false;
      let totalAlunos = 0;
      let dataUltimaColeta = "";
      let mtimeStr = "";

      try {
        const arquivo = obterCaminhoCsvPresenca(config);
        dadosPresentes = true;
        const stat = fs.statSync(arquivo);
        mtimeStr = stat.mtime.toLocaleString("pt-BR");
        const alunos = lerPresencaArquivo(arquivo);
        totalAlunos = alunos.length;
        dataUltimaColeta = path.basename(arquivo);
      } catch {}

      const { contatos, origem } = carregarContatos(config);

      return responderJson(res, 200, {
        escola: config.escola.nome,
        telefone: config.escola.telefoneContato,
        canal: config.canal,
        dadosPresentes,
        totalAlunos,
        dataUltimaColeta: mtimeStr || "Não encontrada",
        arquivoFonte: dataUltimaColeta,
        contatosCadastrados: contatos.size,
        origemContatos: origem,
        regras: config.regras
      });
    }

    // 2. Prévia das Mensagens de Notificação
    if (pathname === "/api/previa" && method === "GET") {
      const { plano, semana, arquivoCsv, mtime } = processarPlanoAtual(config);
      const prontos = plano.itens.filter(i => i.status === "pronto");
      const criticos = plano.itens.filter(i => i.tipo === "critica");
      const semContato = plano.itens.filter(i => i.status === "sem-contato");
      const semConsentimento = plano.itens.filter(i => i.status === "sem-consentimento");

      return responderJson(res, 200, {
        semana: semana.rotulo,
        chaveSemana: semana.chave,
        dataColeta: mtime.toLocaleString("pt-BR"),
        totalAlunos: plano.totalAlunos,
        totalFaltas: plano.itens.length,
        prontosQtd: prontos.length,
        criticosQtd: criticos.length,
        semContatoQtd: semContato.length,
        semConsentimentoQtd: semConsentimento.length,
        ignorados: plano.ignorados,
        itens: plano.itens.map(i => ({
          cgm: i.aluno.cgm,
          aluno: i.valores.aluno,
          turma: i.valores.turma,
          tipo: i.tipo,
          status: i.status,
          presencaSemana: i.valores.presencaSemana,
          presencaSemanaAnterior: i.valores.presencaSemanaAnterior,
          quedaSemana: i.valores.quedaSemana,
          presencaGeral: i.valores.presencaGeral,
          responsavel: i.contato?.responsavel || "Não cadastrado",
          destino: i.destino,
          destinoMascarado: i.destino ? (i.destino.includes("@") ? mascararEmail(i.destino) : mascararTelefone(i.destino)) : "-",
          assunto: i.assunto,
          mensagem: i.texto
        }))
      });
    }

    // 3. Execução dos Disparos
    if (pathname === "/api/notificar/executar" && method === "POST") {
      const body = await lerBodyJson(req);
      const destinoTesteBruto = typeof body.destinoTeste === "string" ? body.destinoTeste.trim() : "";
      let destinoTeste: string | null = null;
      if (destinoTesteBruto) {
        destinoTeste = config.canal === "smtp" ? emailValido(destinoTesteBruto) : normalizarTelefone(destinoTesteBruto);
        if (!destinoTeste) {
          return responderJson(res, 400, {
            erro: `Destino de teste inválido para o canal ${config.canal}.`
          });
        }
      }
      const { plano, semana, historico, mtime } = processarPlanoAtual(config);

      const prontos = plano.itens.filter(i => i.status === "pronto");
      const limite = Math.min(destinoTeste ? 3 : config.maxEnviosPorExecucao, body.limite || 300);
      const fila = (destinoTeste ? plano.itens.filter(i => i.status !== "sem-contato") : prontos).slice(0, limite);

      if (fila.length === 0) {
        return responderJson(res, 200, { sucesso: true, enviados: 0, mensagem: "Nenhuma mensagem pendente para envio." });
      }

      const sender = criarSender(config);
      const runId = randomUUID();
      let enviados = 0;
      let falhas = 0;
      const resultados: any[] = [];

      for (const item of fila) {
        const destino = destinoTeste ?? item.destino!;
        let status: StatusEnvio;
        let erro: string | undefined;
        let idMensagem: string | undefined;

        try {
          const r = await sender.enviar({
            destino,
            assunto: item.assunto,
            texto: item.texto,
            valores: item.valores,
            cgm: item.aluno.cgm,
            tipo: item.tipo
          });
          idMensagem = r.idMensagem;
          status = destinoTeste ? "teste" : sender.canal === "dry-run" ? "simulado" : "enviado";
          enviados++;
        } catch (e) {
          status = "falhou";
          erro = e instanceof Error ? e.message : String(e);
          falhas++;
        }

        await historico.registrar({
          timestamp: new Date().toISOString(),
          runId,
          cgm: item.aluno.cgm,
          destinoHash: hashDestino(destino),
          canal: sender.canal,
          tipo: item.tipo,
          semana: semana.chave,
          status,
          ...(idMensagem ? { idMensagem } : {}),
          ...(erro ? { erro } : {})
        });

        resultados.push({
          cgm: item.aluno.cgm,
          aluno: item.valores.aluno,
          destino: destino.includes("@") ? mascararEmail(destino) : mascararTelefone(destino),
          status,
          erro
        });
      }

      // Atualiza execuções
      const saidaDir = path.resolve(config.saidaDirectory);
      fs.mkdirSync(saidaDir, { recursive: true });
      fs.appendFileSync(
        path.join(saidaDir, "execucoes.jsonl"),
        `${JSON.stringify({
          timestamp: new Date().toISOString(),
          runId,
          canal: sender.canal,
          teste: destinoTeste !== null,
          semana: semana.chave,
          enviados,
          falhas
        })}\n`,
        "utf8"
      );

      return responderJson(res, 200, {
        sucesso: true,
        enviados,
        falhas,
        canal: sender.canal,
        resultados
      });
    }

    // 4. Busca Ativa & Alunos em Risco
    if (pathname === "/api/busca-ativa" && method === "GET") {
      const { alunos, contatos } = processarPlanoAtual(config);
      const casosOrgaos = identificarCasosOrgaosCompetentes(alunos, contatos, config.regras.presencaGeralCriticaAbaixoDe);

      return responderJson(res, 200, {
        totalCasos: casosOrgaos.length,
        alunos: casosOrgaos.map(c => ({
          cgm: c.aluno.cgm,
          nome: c.aluno.nome,
          turmas: c.aluno.turmas,
          presencaGeral: c.aluno.presencaGeral,
          presencaSemana: c.aluno.presencaSemanaAtual,
          motivos: c.motivos,
          responsaveis: c.contatos.map(x => `${x.responsavel} (${x.telefone ? mascararTelefone(x.telefone) : "sem fone"})`).join("; ")
        }))
      });
    }

    // 5. Salvar Novo Contato de Aluno
    if (pathname === "/api/contatos/salvar" && method === "POST") {
      const body = await lerBodyJson(req);
      const cgm = String(body.cgm || "").trim().replace(/\D/g, "");
      const responsavel = String(body.responsavel || "").trim();
      const telefoneBruto = String(body.telefone || "").trim();
      const telefone = normalizarTelefone(telefoneBruto);

      if (!cgm || !responsavel || !telefone) {
        return responderJson(res, 400, { erro: "CGM, Responsável e Telefone válido são obrigatórios." });
      }

      const arquivoContatos = path.resolve(config.contatosCsv);
      fs.mkdirSync(path.dirname(arquivoContatos), { recursive: true });

      if (!fs.existsSync(arquivoContatos)) {
        fs.writeFileSync(arquivoContatos, "cgm;aluno;responsavel;telefone;email;consentimento\n", "utf8");
      }

      const novaLinha = `${cgm};;${responsavel};${telefone};;sim\n`;
      fs.appendFileSync(arquivoContatos, novaLinha, "utf8");

      return responderJson(res, 200, { sucesso: true, mensagem: `Contato de ${responsavel} cadastrado com sucesso!` });
    }

    // 6. Notificação Oficial do Conselho Tutelar (HTML para Impressão)
    if (pathname === "/api/conselho-tutelar/resumo" && method === "GET") {
      const r = casosConselhoTutelar(config);
      return responderJson(res, 200, {
        dadosPresentes: r !== null,
        totalCasos: r?.length ?? 0,
        limite: config.regras.presencaGeralCriticaAbaixoDe
      });
    }

    if (pathname === "/conselho-tutelar" && method === "GET") {
      const casos = casosConselhoTutelar(config);
      if (casos === null) {
        return responderHtml(res, 200, paginaAviso(
          "Ainda não há dados para a ficha",
          "Nenhuma coleta do Power BI foi feita neste computador, então não há alunos para avaliar. Volte ao painel, clique em “🔄 Atualizar dados” e, quando terminar, emita a ficha de novo."
        ));
      }
      if (casos.length === 0) {
        return responderHtml(res, 200, paginaAviso(
          "Nenhum aluno precisa de ficha agora",
          `Nenhum aluno está com frequência geral abaixo de ${config.regras.presencaGeralCriticaAbaixoDe}% ou com os outros critérios de encaminhamento ao Conselho Tutelar na última coleta.`
        ));
      }

      const html = gerarHtmlNotificacaoConselhoTutelar({
        escolaNome: config.escola.nome,
        telefoneContato: config.escola.telefoneContato,
        municipio: "Medianeira - PR",
        dataGeracao: new Date().toLocaleDateString("pt-BR"),
        alunos: casos
      });

      return responderHtml(res, 200, html);
    }

    // 7. Rodar Consolidação Geral
    if (pathname === "/api/consolidar" && method === "POST") {
      try {
        const resultado = consolidateMetrics(config.dataDirectory);
        return responderJson(res, 200, { sucesso: true, mensagem: "Consolidação e Busca Ativa geradas com êxito!", resumo: resultado });
      } catch (err: any) {
        return responderJson(res, 500, { erro: err?.message || String(err) });
      }
    }

    // 8. Histórico de Notificações
    if (pathname === "/api/historico" && method === "GET") {
      const arquivoExec = path.resolve(config.saidaDirectory, "execucoes.jsonl");
      const arquivoEnvios = path.resolve(config.saidaDirectory, "envios.jsonl");
      const execucoes: any[] = [];
      const envios: any[] = [];

      if (fs.existsSync(arquivoExec)) {
        const linhas = fs.readFileSync(arquivoExec, "utf8").split(/\r?\n/).filter(Boolean);
        for (const l of linhas.slice(-15).reverse()) {
          try { execucoes.push(JSON.parse(l)); } catch {}
        }
      }

      if (fs.existsSync(arquivoEnvios)) {
        const linhas = fs.readFileSync(arquivoEnvios, "utf8").split(/\r?\n/).filter(Boolean);
        for (const l of linhas.slice(-30).reverse()) {
          try { envios.push(JSON.parse(l)); } catch {}
        }
      }

      return responderJson(res, 200, { execucoes, envios });
    }

    // 8b. Bilhetes de cadastro pelo WhatsApp (código + QR por aluno)
    if (pathname === "/api/cadastro/resumo" && method === "GET") {
      return responderJson(res, 200, resumoCadastros(config));
    }

    if (pathname === "/bilhetes" && method === "GET") {
      try {
        const r = await gerarBilhetes(config, {
          turma: url.searchParams.get("turma") || undefined,
          semCadastro: url.searchParams.get("semCadastro") === "1",
          botaoImprimir: true
        });
        return responderHtml(res, 200, r.html);
      } catch (err: any) {
        const msg = String(err?.message || err).replace(/[&<>]/g, (c: string) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!);
        return responderHtml(res, 200, `<!doctype html><meta charset="utf-8"><body style="font-family:Arial;padding:40px;max-width:640px"><h2>Não foi possível gerar os bilhetes</h2><p>${msg}</p></body>`);
      }
    }

    // 9. Página Principal da Interface Gráfica (Dashboard SPA)
    if (pathname === "/" || pathname === "/index.html") {
      return responderHtml(res, 200, gerarHtmlDashboard());
    }

    responderJson(res, 404, { erro: "Rota não encontrada" });
  } catch (error: any) {
    responderJson(res, 500, { erro: error?.message || String(error) });
  }
});

function gerarHtmlLogin(contaConfigurada: boolean): string {
  const avisoSemConta = contaConfigurada
    ? ""
    : `<p class="aviso">O acesso ainda não foi criado. No computador do CostaPresença, preencha <b>PAINEL_USUARIO</b> e <b>PAINEL_SENHA</b> no arquivo .env e recarregue esta página.</p>`;
  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Entrar | CostaPresença</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: "Segoe UI", system-ui, -apple-system, sans-serif; background: #f8fafc; color: #0f172a; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 20px; }
    .caixa { background: #fff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 32px; width: 100%; max-width: 380px; box-shadow: 0 10px 15px -3px rgb(0 0 0 / 0.08); }
    h1 { font-size: 22px; margin-bottom: 4px; text-align: center; }
    .sub { color: #64748b; font-size: 14px; margin-bottom: 22px; text-align: center; }
    .logo { display: block; width: 96px; height: 96px; margin: 0 auto 14px; }
    .caixa { border-top: 5px solid #5d7d3c; }
    label { display: block; font-size: 12px; font-weight: 600; color: #475569; margin-bottom: 4px; }
    input { width: 100%; padding: 10px 12px; border: 1px solid #e2e8f0; border-radius: 6px; font-size: 15px; margin-bottom: 14px; }
    button { width: 100%; padding: 11px; border: none; border-radius: 6px; background: #1e40af; color: #fff; font-size: 15px; font-weight: 600; cursor: pointer; }
    button:hover { background: #1d4ed8; }
    button:disabled { opacity: 0.6; cursor: default; }
    .erro { color: #b91c1c; font-size: 14px; margin-bottom: 12px; min-height: 1em; }
    .aviso { background: #fef3c7; color: #92400e; font-size: 13px; padding: 10px 12px; border-radius: 8px; margin-bottom: 16px; }
  </style>
</head>
<body>
  <form class="caixa" id="form">
    <img class="logo" src="/logo-escola.webp" alt="Logo do colégio" width="96" height="96">
    <h1>CostaPresença</h1>
    <p class="sub">Painel da secretaria. Entre para continuar.</p>
    ${avisoSemConta}
    <label for="usuario">Usuário</label>
    <input id="usuario" name="usuario" autocomplete="username" autofocus required>
    <label for="senha">Senha</label>
    <input id="senha" name="senha" type="password" autocomplete="current-password" required>
    <div class="erro" id="erro"></div>
    <button type="submit" id="entrar">Entrar</button>
  </form>
  <script>
    document.getElementById("form").addEventListener("submit", async function (ev) {
      ev.preventDefault();
      const erro = document.getElementById("erro");
      const btn = document.getElementById("entrar");
      erro.innerText = "";
      btn.disabled = true;
      try {
        const res = await fetch("/api/login", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ usuario: document.getElementById("usuario").value, senha: document.getElementById("senha").value })
        });
        const r = await res.json();
        if (res.ok) { location.href = "/"; return; }
        erro.innerText = r.erro || "Não foi possível entrar.";
        document.getElementById("senha").value = "";
      } catch (e) {
        erro.innerText = "Sem resposta do painel. Ele está ligado?";
      } finally {
        btn.disabled = false;
      }
    });
  </script>
</body>
</html>`;
}

function gerarHtmlDashboard(): string {
  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Sistema de Frequência Escolar | CostaPresença</title>
  <style>
    :root {
      --primary: #1e40af;
      --primary-hover: #1d4ed8;
      --bg: #f8fafc;
      --surface: #ffffff;
      --text: #0f172a;
      --text-muted: #64748b;
      --border: #e2e8f0;
      --success: #15803d;
      --warning: #b45309;
      --danger: #b91c1c;
      --radius: 10px;
      --shadow: 0 4px 6px -1px rgb(0 0 0 / 0.07), 0 2px 4px -2px rgb(0 0 0 / 0.07);
      --escola-azul: #233149;
      --escola-verde: #5d7d3c;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: "Segoe UI", system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--text); line-height: 1.5; }
    
    header { background: var(--escola-azul); color: #fff; padding: 10px 28px; display: flex; justify-content: space-between; align-items: center; gap: 16px; border-bottom: 4px solid var(--escola-verde); }
    .brand { display: flex; align-items: center; gap: 14px; min-width: 0; }
    .brand img { width: 54px; height: 54px; flex: none; filter: drop-shadow(0 2px 4px rgb(0 0 0 / 0.35)); }
    .brand-textos { display: flex; flex-direction: column; min-width: 0; }
    .brand h1 { font-size: 19px; font-weight: 700; letter-spacing: -0.3px; line-height: 1.2; }
    .brand small { font-size: 12.5px; color: #c7d2e0; }
    .badge-canal { background: #0369a1; padding: 4px 10px; border-radius: 6px; font-size: 12px; font-weight: 600; text-transform: uppercase; }

    nav { background: #ffffff; border-bottom: 1px solid var(--border); padding: 0 28px; display: flex; gap: 24px; }
    .nav-btn { background: none; border: none; padding: 14px 4px; font-size: 14px; font-weight: 600; color: var(--text-muted); cursor: pointer; border-bottom: 3px solid transparent; }
    .nav-btn.active { color: var(--primary); border-bottom-color: var(--primary); }

    main { max-width: 1350px; margin: 24px auto; padding: 0 20px; }
    .tab-content { display: none; }
    .tab-content.active { display: block; }

    /* Cards */
    .metrics-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 18px; margin-bottom: 24px; }
    .metric-card { background: var(--surface); padding: 20px; border-radius: var(--radius); border: 1px solid var(--border); box-shadow: var(--shadow); }
    .metric-title { font-size: 13px; color: var(--text-muted); font-weight: 600; text-transform: uppercase; }
    .metric-val { font-size: 28px; font-weight: 800; margin-top: 6px; color: var(--text); }
    .metric-sub { font-size: 12px; color: var(--text-muted); margin-top: 4px; }

    /* Barra de Ações */
    .action-bar { background: var(--surface); padding: 16px 20px; border-radius: var(--radius); border: 1px solid var(--border); margin-bottom: 20px; display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 12px; }
    .btn { padding: 9px 16px; border-radius: 6px; font-size: 14px; font-weight: 600; cursor: pointer; border: none; display: inline-flex; align-items: center; gap: 8px; transition: 0.15s ease; }
    .btn-primary { background: var(--primary); color: #fff; }
    .btn-primary:hover { background: var(--primary-hover); }
    .btn-success { background: var(--success); color: #fff; }
    .btn-success:hover { background: #166534; }
    .btn-outline { background: transparent; border: 1px solid var(--border); color: var(--text); }
    .btn-outline:hover { background: #f1f5f9; }

    /* Tabelas */
    .table-container { background: var(--surface); border-radius: var(--radius); border: 1px solid var(--border); overflow-x: auto; box-shadow: var(--shadow); }
    table { width: 100%; border-collapse: collapse; text-align: left; font-size: 13.5px; }
    th { background: #f8fafc; padding: 12px 16px; border-bottom: 1px solid var(--border); color: #475569; font-weight: 700; text-transform: uppercase; font-size: 12px; }
    td { padding: 12px 16px; border-bottom: 1px solid var(--border); }
    tr:hover { background: #f8fafc; }

    .tag { display: inline-block; padding: 3px 8px; border-radius: 999px; font-size: 11px; font-weight: 700; text-transform: uppercase; }
    .tag-falta { background: #fef3c7; color: #92400e; }
    .tag-critica { background: #fee2e2; color: #991b1b; }
    .tag-pronto { background: #dcfce7; color: #166534; }
    .tag-sem-contato { background: #f1f5f9; color: #475569; }
    .tag-sem-consent { background: #fef3c7; color: #b45309; }

    /* Modal */
    .modal-overlay { display: none; position: fixed; inset: 0; background: rgba(0,0,0,0.5); align-items: center; justify-content: center; z-index: 100; }
    .modal-overlay.active { display: flex; }
    .modal-box { background: #fff; border-radius: 12px; padding: 24px; width: 90%; max-width: 520px; box-shadow: 0 20px 25px -5px rgb(0 0 0 / 0.2); }
    .modal-box h3 { margin-bottom: 12px; font-size: 18px; }
    .form-group { margin-bottom: 14px; }
    .form-group label { display: block; font-size: 12px; font-weight: 600; margin-bottom: 4px; color: #475569; }
    .form-group input, .form-group select { width: 100%; padding: 8px 12px; border: 1px solid var(--border); border-radius: 6px; font-size: 14px; }

    .config-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(380px, 1fr)); gap: 18px; margin-bottom: 20px; align-items: start; }
    .config-card { background: var(--surface); padding: 20px; border-radius: var(--radius); border: 1px solid var(--border); box-shadow: var(--shadow); }
    .config-card h3 { font-size: 15px; margin-bottom: 4px; }
    .card-cab { display: flex; gap: 12px; align-items: flex-start; margin-bottom: 16px; padding-bottom: 14px; border-bottom: 1px solid var(--border); }
    .card-cab h3 { margin: 0 0 2px; }
    .card-cab p { font-size: 13px; color: var(--text-muted); }
    .card-icone { flex: none; width: 42px; height: 42px; border-radius: 10px; display: flex; align-items: center; justify-content: center; font-size: 21px; }
    .ic-azul { background: #dbeafe; } .ic-verde { background: #dcfce7; } .ic-ambar { background: #fef3c7; } .ic-roxo { background: #ede9fe; } .ic-cinza { background: #e2e8f0; }
    .acao-bloco { padding: 14px; border: 1px solid var(--border); border-radius: 8px; background: #f8fafc; margin-bottom: 14px; }
    .acao-bloco > label { display: flex; gap: 8px; align-items: center; font-size: 14px; font-weight: 700; color: var(--text); margin-bottom: 4px; }
    .config-topo { display: flex; align-items: center; gap: 14px; flex-wrap: wrap; margin-bottom: 18px; }
    .config-topo .config-titulo { flex: 1; min-width: 240px; }
    .config-topo h2 { font-size: 20px; }
    .config-topo p { font-size: 13px; color: var(--text-muted); }
    .verificacao { border: 1px solid #cbd5e1; border-left: 6px solid #94a3b8; background: #f1f5f9; border-radius: 12px; padding: 18px 20px; margin-bottom: 20px; }
    .verificacao.ok { border-color: #86efac; border-left-color: #16a34a; background: #f0fdf4; }
    .verificacao.pendente { border-color: #fcd34d; border-left-color: #d97706; background: #fffbeb; }
    .verificacao-cab { display: flex; gap: 14px; align-items: center; flex-wrap: wrap; width: 100%; background: none; border: none; padding: 0; font: inherit; color: inherit; text-align: left; cursor: pointer; }
    .verificacao-cab:disabled { cursor: default; }
    .verificacao-seta { flex: none; width: 28px; height: 28px; border-radius: 50%; display: flex; align-items: center; justify-content: center; background: #fff; border: 1px solid var(--border); transition: transform 0.2s ease; }
    .verificacao-seta::before { content: ""; width: 7px; height: 7px; border-right: 2px solid #334155; border-bottom: 2px solid #334155; transform: translateX(-1px) rotate(-45deg); }
    .verificacao.aberta .verificacao-seta { transform: rotate(90deg); }
    .verificacao-cab:disabled .verificacao-seta { visibility: hidden; }
    .verificacao .situacao-lista { display: none; margin-top: 14px; }
    .verificacao.aberta .situacao-lista { display: grid; }
    .verificacao-icone { font-size: 30px; line-height: 1; }
    .verificacao-titulo { display: block; font-size: 16px; font-weight: 700; }
    .verificacao-dica { display: block; font-size: 13px; color: var(--text-muted); }
    .verificacao-placar { margin-left: auto; font-weight: 800; font-size: 13px; padding: 6px 12px; border-radius: 999px; background: #fff; border: 1px solid var(--border); white-space: nowrap; }
    .wa-card { grid-column: 1 / -1; }
    .wa-partes { display: grid; grid-template-columns: repeat(auto-fit, minmax(340px, 1fr)); gap: 18px; margin-bottom: 14px; }
    .wa-parte { border: 1px solid var(--border); border-radius: 10px; padding: 14px 16px 4px; background: #f8fafc; }
    .wa-parte h4 { margin: 0 0 4px; font-size: 14.5px; color: #1e293b; }
    .wa-parte > p { margin: 0 0 12px; font-size: 12.5px; color: var(--text-muted); }
    .wa-ngrok { margin-bottom: 14px; padding: 10px 12px; border-radius: 8px; font-size: 12.5px; background: #fef3c7; color: #92400e; }
    .wa-ngrok.ok { background: #dcfce7; color: #166534; }
    .wa-ngrok code { word-break: break-all; font-size: 12.5px; }
    .wa-rotulo { display: flex; align-items: center; gap: 8px; }
    .wa-chip { font-size: 11px; font-weight: 700; padding: 2px 8px; border-radius: 999px; background: #fef3c7; color: #92400e; }
    .wa-chip.ok { background: #dcfce7; color: #166534; }
    .wa-linha { display: flex; gap: 6px; }
    .wa-linha input { flex: 1; min-width: 0; }
    .wa-linha .btn { padding: 6px 10px; font-size: 13px; white-space: nowrap; }
    .wa-gerado { display: none; margin-top: 6px; padding: 8px 10px; border-radius: 6px; background: #eff6ff; border: 1px solid #bfdbfe; font-size: 12.5px; }
    .wa-gerado code { font-size: 13px; word-break: break-all; }
    .conta-campos { display: grid; grid-template-columns: 1fr 1fr; gap: 0 14px; }
    .conta-campos .inteiro { grid-column: 1 / -1; }
    .fab-config { position: fixed; right: 24px; bottom: 24px; width: 58px; height: 58px; border-radius: 50%; background: var(--escola-azul); color: #fff; font-size: 26px; border: 3px solid var(--escola-verde); box-shadow: 0 8px 20px rgb(0 0 0 / 0.25); cursor: pointer; z-index: 90; display: flex; align-items: center; justify-content: center; transition: transform 0.2s ease; }
    .fab-config:hover { transform: rotate(60deg) scale(1.06); }
    .fab-config::after { content: "Configurações"; position: absolute; right: 70px; background: var(--escola-azul); color: #fff; font-size: 13px; font-weight: 600; padding: 6px 10px; border-radius: 6px; white-space: nowrap; opacity: 0; pointer-events: none; transition: opacity 0.15s; }
    .fab-config:hover::after { opacity: 1; transform: rotate(-60deg); }
    @media (max-width: 640px) { .conta-campos { grid-template-columns: 1fr; } header { padding: 10px 16px; } .brand h1 { font-size: 16px; } }
    .config-card > p { font-size: 13px; color: var(--text-muted); margin-bottom: 14px; }
    .form-group small { display: block; color: var(--text-muted); font-size: 12px; margin-top: 3px; }
    .form-check { display: flex; gap: 8px; align-items: flex-start; font-size: 14px; margin-bottom: 14px; }
    .form-check input { margin-top: 4px; }
    .situacao-lista { list-style: none; display: grid; grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); gap: 8px; }
    .situacao-lista li { display: flex; gap: 10px; align-items: flex-start; padding: 10px 12px; border-radius: 8px; background: #fff; border: 1px solid var(--border); font-size: 13.5px; }
    .situacao-lista li.pendente { border-color: #fcd34d; }
    .sit-ic { flex: none; width: 22px; height: 22px; border-radius: 50%; display: flex; align-items: center; justify-content: center; font-size: 12px; font-weight: 800; color: #fff; background: #16a34a; }
    .situacao-lista li.pendente .sit-ic { background: #d97706; }
    .coleta-andamento { display: none; background: #eff6ff; border: 1px solid #bfdbfe; border-left: 6px solid var(--primary); border-radius: 12px; padding: 16px 20px; margin-bottom: 20px; }
    .coleta-andamento.ok { background: #f0fdf4; border-color: #86efac; border-left-color: #16a34a; }
    .coleta-andamento.erro { background: #fef2f2; border-color: #fca5a5; border-left-color: #dc2626; }
    .coleta-cab { display: flex; align-items: center; gap: 12px; }
    .coleta-cab strong { font-size: 15px; }
    .coleta-cab span { font-size: 13px; color: #334155; }
    .coleta-andamento details { margin-top: 10px; font-size: 12px; color: #475569; }
    .coleta-andamento pre { margin-top: 6px; background: #fff; border: 1px solid var(--border); border-radius: 6px; padding: 8px 10px; white-space: pre-wrap; max-height: 180px; overflow: auto; font-size: 11.5px; }
    .girando { width: 22px; height: 22px; border: 3px solid #bfdbfe; border-top-color: var(--primary); border-radius: 50%; animation: girar 0.9s linear infinite; flex: none; }
    @keyframes girar { to { transform: rotate(360deg); } }
    .btn:disabled { opacity: 0.6; cursor: default; }
    .toast { position: fixed; bottom: 96px; right: 24px; background: #0f172a; color: #fff; padding: 12px 20px; border-radius: 8px; font-size: 14px; box-shadow: var(--shadow); display: none; z-index: 200; }
  </style>
</head>
<body>
  <header>
    <div class="brand">
      <img src="/logo-escola.webp" alt="Logo do colégio" width="54" height="54">
      <div class="brand-textos">
        <h1 id="headerEscola">CostaPresença</h1>
        <small id="headerSub">Painel da secretaria</small>
      </div>
    </div>
    <div style="display: flex; gap: 10px; align-items: center;">
      <span class="badge-canal" id="headerCanal">Modo: Carregando</span>
      <span id="headerUsuario" style="font-size: 13px; color: #cbd5e1;"></span>
      <button class="btn btn-outline" style="color: #fff; border-color: #475569; padding: 5px 12px; font-size: 13px;" onclick="sair()">Sair</button>
    </div>
  </header>

  <nav>
    <button class="nav-btn active" data-aba="aba-visao" onclick="trocarAba('aba-visao')">📊 Visão Geral</button>
    <button class="nav-btn" data-aba="aba-notificacoes" onclick="trocarAba('aba-notificacoes')">💬 Notificações aos Pais</button>
    <button class="nav-btn" data-aba="aba-busca-ativa" onclick="trocarAba('aba-busca-ativa')">🚨 Busca Ativa / Conselho</button>
    <button class="nav-btn" data-aba="aba-contatos" onclick="trocarAba('aba-contatos')">👥 Cadastro de Telefones</button>
    <button class="nav-btn" data-aba="aba-bilhetes" onclick="trocarAba('aba-bilhetes')">🎟️ Bilhetes do WhatsApp</button>
    <button class="nav-btn" data-aba="aba-historico" onclick="trocarAba('aba-historico')">📜 Histórico de Disparos</button>
  </nav>

  <main>
    <div id="avisoSenhaPadrao" style="display: none; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin-bottom: 18px; padding: 10px 16px; border-radius: 10px; background: #fef3c7; border: 1px solid #fcd34d; color: #92400e; font-size: 13.5px;">
      <span>🔑 O painel ainda usa a <b>senha padrão</b>. Ela só funciona neste computador; troque-a para liberar o acesso pelo link público.</span>
      <button class="btn btn-outline" type="button" style="padding: 5px 12px; font-size: 13px;" onclick="irParaConta()">Trocar senha</button>
    </div>
    <div class="coleta-andamento" id="coletaAndamento">
      <div class="coleta-cab">
        <div class="girando" id="coletaGirando"></div>
        <div>
          <strong id="coletaTitulo">Atualizando os dados...</strong><br>
          <span id="coletaEtapa"></span>
        </div>
        <button class="btn btn-primary" id="coletaLogin" type="button" style="margin-left: auto; display: none;" onclick="entrarNoPowerBi()">🔑 Entrar no Power BI</button>
        <button class="btn btn-outline" id="coletaFechar" type="button" style="display: none;" onclick="document.getElementById('coletaAndamento').style.display = 'none'">Fechar</button>
      </div>
      <details><summary>Ver detalhes</summary><pre id="coletaLinhas"></pre></details>
    </div>

    <!-- ABA 1: VISÃO GERAL -->
    <section id="aba-visao" class="tab-content active">
      <div class="metrics-grid">
        <div class="metric-card">
          <div class="metric-title">Alunos Monitorados</div>
          <div class="metric-val" id="cardTotalAlunos">-</div>
          <div class="metric-sub" id="cardDataColeta">Carregando dados...</div>
        </div>
        <div class="metric-card">
          <div class="metric-title">Quedas na Semana</div>
          <div class="metric-val" id="cardFaltasSemana" style="color: #b45309;">-</div>
          <div class="metric-sub">Abaixo de 100% no período</div>
        </div>
        <div class="metric-card">
          <div class="metric-title">Infrequência Crítica (&lt;75%)</div>
          <div class="metric-val" id="cardCriticos" style="color: #b91c1c;">-</div>
          <div class="metric-sub">Abaixo do limite legal da LDB</div>
        </div>
        <div class="metric-card">
          <div class="metric-title">Mensagens Prontas</div>
          <div class="metric-val" id="cardProntos" style="color: #15803d;">-</div>
          <div class="metric-sub">Com contato e consentimento</div>
        </div>
      </div>

      <div class="action-bar">
        <div>
          <h2 style="font-size: 16px;">Operações Rápidas da Secretaria</h2>
          <p style="font-size: 13px; color: var(--text-muted);">Execute as rotinas sem precisar abrir comandos no terminal.</p>
        </div>
        <div style="display: flex; gap: 10px; flex-wrap: wrap;">
          <button class="btn btn-outline btn-atualizar-dados" onclick="atualizarDados()" title="Busca os dados mais recentes no Power BI e refaz a prévia (não envia mensagens)">🔄 Atualizar dados</button>
          <button class="btn btn-primary" onclick="abrirModalDisparo()">🚀 Disparar Mensagens aos Pais</button>
          <button class="btn btn-outline" type="button" onclick="emitirFichaConselho()">📋 Emitir Ficha do Conselho Tutelar</button>
          <button class="btn btn-outline" onclick="entrarNoPowerBi()">🔑 Entrar no Power BI</button>
        </div>
      </div>
    </section>

    <!-- ABA 2: NOTIFICAÇÕES -->
    <section id="aba-notificacoes" class="tab-content">
      <div class="action-bar">
        <div style="display: flex; gap: 12px; align-items: center;">
          <h2 style="font-size: 16px;">Prévia das Notificações</h2>
          <span id="rotuloSemana" style="font-size: 13px; font-weight: 600; color: #475569;"></span>
        </div>
        <div style="display: flex; gap: 10px;">
          <button class="btn btn-outline btn-atualizar-dados" onclick="atualizarDados()" title="Busca os dados mais recentes no Power BI e refaz a prévia (não envia mensagens)">🔄 Atualizar dados</button>
          <button class="btn btn-success" onclick="abrirModalDisparo()">🚀 Enviar Mensagens aos Responsáveis</button>
        </div>
      </div>

      <div class="table-container">
        <table>
          <thead>
            <tr>
              <th>Status</th>
              <th>Tipo</th>
              <th>Estudante</th>
              <th>Turma</th>
              <th>Sem. Anterior</th>
              <th>Presença Sem.</th>
              <th>Queda</th>
              <th>Presença Geral</th>
              <th>Responsável</th>
              <th>Telefone</th>
              <th>Ações</th>
            </tr>
          </thead>
          <tbody id="corpoTabelaPrevia">
            <tr><td colspan="11" style="text-align: center; padding: 20px;">Carregando prévia...</td></tr>
          </tbody>
        </table>
      </div>
    </section>

    <!-- ABA 3: BUSCA ATIVA & CONSELHO -->
    <section id="aba-busca-ativa" class="tab-content">
      <div class="action-bar">
        <div>
          <h2 style="font-size: 16px;">Painel de Busca Ativa & Encaminhamentos</h2>
          <p style="font-size: 13px; color: var(--text-muted);">Estudantes que demandam intervenção pedagógica ou notificação ao Conselho Tutelar.</p>
        </div>
        <div>
          <button class="btn btn-primary" type="button" onclick="emitirFichaConselho()">🖨️ Imprimir Ficha FICAI / Conselho Tutelar</button>
        </div>
      </div>

      <div class="table-container">
        <table>
          <thead>
            <tr>
              <th>Estudante</th>
              <th>CGM</th>
              <th>Turma</th>
              <th>Presença Geral</th>
              <th>Motivos de Alerta</th>
              <th>Contatos Registrados</th>
            </tr>
          </thead>
          <tbody id="corpoTabelaBuscaAtiva">
            <tr><td colspan="6" style="text-align: center; padding: 20px;">Carregando casos...</td></tr>
          </tbody>
        </table>
      </div>
    </section>

    <!-- ABA 4: GERENCIAR CONTATOS -->
    <section id="aba-contatos" class="tab-content">
      <div class="action-bar">
        <div>
          <h2 style="font-size: 16px;">Cadastrar Telefone de Responsável</h2>
          <p style="font-size: 13px; color: var(--text-muted);">Cadastre o telefone do pai/mãe diretamente para incluir nos avisos de falta.</p>
        </div>
        <button class="btn btn-primary" onclick="abrirModalNovoContato()">➕ Novo Contato</button>
      </div>

      <div class="table-container">
        <table>
          <thead>
            <tr>
              <th>CGM</th>
              <th>Estudante</th>
              <th>Turma</th>
              <th>Presença na Semana</th>
              <th>Status do Contato</th>
              <th>Ação</th>
            </tr>
          </thead>
          <tbody id="corpoTabelaContatosPendentes">
            <tr><td colspan="6" style="text-align: center; padding: 20px;">Carregando pendências...</td></tr>
          </tbody>
        </table>
      </div>
    </section>

    <!-- ABA: BILHETES DE CADASTRO PELO WHATSAPP -->
    <section id="aba-bilhetes" class="tab-content">
      <div class="action-bar">
        <div>
          <h2 style="font-size: 16px;">Bilhetes de cadastro pelo WhatsApp</h2>
          <p style="font-size: 13px; color: var(--text-muted);">Cada aluno tem um código. O responsável aponta a câmera para o QR do bilhete, envia a mensagem e passa a receber os avisos de falta.</p>
        </div>
      </div>
      <div id="bilhetesAviso" style="display:none; margin-bottom: 16px; padding: 12px 16px; border-radius: 8px; background: #fef3c7; color: #92400e; font-size: 14px;"></div>
      <div class="metrics-grid">
        <div class="metric-card">
          <div class="metric-title">Alunos com responsável</div>
          <div class="metric-val" id="bilCobertos" style="color: #15803d;">-</div>
          <div class="metric-sub" id="bilPercentual">recebendo avisos pelo WhatsApp</div>
        </div>
        <div class="metric-card">
          <div class="metric-title">Responsáveis cadastrados</div>
          <div class="metric-val" id="bilResponsaveis">-</div>
          <div class="metric-sub">pais e mães que enviaram o código</div>
        </div>
        <div class="metric-card">
          <div class="metric-title">WhatsApp no bilhete</div>
          <div class="metric-val" id="bilNumero" style="font-size: 22px;">-</div>
          <div class="metric-sub">número impresso e dentro do QR</div>
        </div>
      </div>
      <div class="action-bar">
        <div style="display:flex; flex-wrap: wrap; gap: 16px; align-items: center;">
          <select id="bilTurma" style="padding: 8px; min-width: 240px; border: 1px solid var(--border); border-radius: 6px; font-size: 14px;"><option value="">Todas as turmas</option></select>
          <label style="font-size: 14px; display:flex; gap: 8px; align-items: center;">
            <input type="checkbox" id="bilSemCadastro"> Só alunos que ainda não têm responsável
          </label>
        </div>
        <button class="btn btn-primary" onclick="abrirBilhetes()">🖨️ Abrir bilhetes para imprimir</button>
      </div>
      <p style="font-size: 13px; color: var(--text-muted);">Gerar de novo não muda os códigos: um bilhete já entregue continua valendo. Para reimprimir o bilhete de uma turma, escolha a turma e abra de novo.</p>
    </section>

    <!-- ABA 5: HISTÓRICO -->
    <section id="aba-historico" class="tab-content">
      <div class="action-bar">
        <h2 style="font-size: 16px;">Registro Auditável de Execuções</h2>
        <button class="btn btn-outline" onclick="carregarHistorico()">🔄 Atualizar</button>
      </div>

      <div class="table-container">
        <table>
          <thead>
            <tr>
              <th>Data/Hora</th>
              <th>Canal</th>
              <th>Semana</th>
              <th>Enviados</th>
              <th>Falhas</th>
              <th>Tipo</th>
            </tr>
          </thead>
          <tbody id="corpoTabelaHistorico">
            <tr><td colspan="6" style="text-align: center; padding: 20px;">Carregando histórico...</td></tr>
          </tbody>
        </table>
      </div>
    </section>

    <!-- ABA: CONFIGURAÇÕES (aberta pelo botão flutuante ⚙️) -->
    <section id="aba-config" class="tab-content">
      <div class="config-topo">
        <button class="btn btn-outline" type="button" onclick="trocarAba('aba-visao')">← Voltar ao painel</button>
        <div class="config-titulo">
          <h2>⚙️ Configurações</h2>
          <p>Valem a partir da próxima coleta. Só podem ser alteradas no computador do CostaPresença; o acesso ao painel (no fim da página) pode ser trocado de qualquer lugar.</p>
        </div>
        <button class="btn btn-success" id="btnSalvarConfig" onclick="salvarConfig()">💾 Salvar configurações</button>
      </div>

      <div class="verificacao" id="cfgVerificacao">
        <button type="button" class="verificacao-cab" id="cfgVerifCab" onclick="alternarVerificacao()" aria-expanded="false" aria-controls="cfgSituacao">
          <span class="verificacao-seta" aria-hidden="true"></span>
          <span class="verificacao-icone" id="cfgVerifIcone">🔎</span>
          <span>
            <span class="verificacao-titulo" id="cfgVerifTitulo">Verificando este computador...</span>
            <span class="verificacao-dica" id="cfgVerifDica">Clique para ver os detalhes.</span>
          </span>
          <span class="verificacao-placar" id="cfgVerifPlacar"></span>
        </button>
        <ul class="situacao-lista" id="cfgSituacao"><li>Carregando...</li></ul>
      </div>

      <div id="configErro" style="display:none; margin-bottom: 16px; padding: 12px 16px; border-radius: 8px; background: #fee2e2; color: #991b1b; font-size: 14px;"></div>

      <div class="config-grid">
        <div class="config-card">
          <div class="card-cab">
            <span class="card-icone ic-azul">📡</span>
            <div><h3>Coleta no Power BI</h3><p>Como a escola aparece nos filtros do Power BI da SEED e quais relatórios abrir.</p></div>
          </div>
          <div class="form-group">
            <label for="cfgEscolaNome">Nome da escola no filtro ESCOLA</label>
            <input id="cfgEscolaNome" type="text">
            <small>Exatamente como aparece no Power BI, que costuma abreviar (ex.: ARTHUR DA C SILVA). Se não bater, a coleta para por segurança.</small>
          </div>
          <div class="form-group"><label for="cfgNre">NRE</label><input id="cfgNre" type="text"></div>
          <div class="form-group"><label for="cfgMunicipio">Município</label><input id="cfgMunicipio" type="text"></div>
          <div class="form-group"><label for="cfgAno">Ano letivo</label><input id="cfgAno" type="number" min="2020" max="2040"></div>
          <div class="form-group">
            <label for="cfgPresenteUrl">Endereço do relatório Presente Estadual</label>
            <input id="cfgPresenteUrl" type="url" placeholder="https://app.powerbi.com/groups/me/apps/...">
            <small>Preenchido sozinho quando você abre o relatório na janela do “Entrar no Power BI”. Também dá para colar o endereço da barra do navegador. Vazio, a coleta fica desligada.</small>
          </div>
          <div class="form-group">
            <label for="cfgPresenteNome">Título do relatório Presente Estadual</label>
            <input id="cfgPresenteNome" type="text">
            <small>Texto que aparece no topo do relatório; a coleta confere se abriu a página certa.</small>
          </div>
          <div class="form-group">
            <label for="cfgAprendizagemUrl">Endereço do relatório Aprendizagem Paraná (Pré-Conselho)</label>
            <input id="cfgAprendizagemUrl" type="url" placeholder="Deixe vazio para não coletar o Pré-Conselho">
          </div>
          <div class="form-group"><label for="cfgAprendizagemNome">Título do relatório Aprendizagem Paraná</label><input id="cfgAprendizagemNome" type="text"></div>
          <label class="form-check">
            <input type="checkbox" id="cfgColetaGenerica">
            <span>Ativar também a coleta genérica do Presente Estadual (etapa 1/5)<br><small style="color: var(--text-muted);">Deixe desligado: a lista de alunos vem da etapa 3/5. Ligado, a atualização fica uns 2 minutos mais lenta.</small></span>
          </label>
        </div>

        <div class="config-card">
          <div class="card-cab">
            <span class="card-icone ic-verde">🏫</span>
            <div><h3>Escola</h3><p>Dados que aparecem no topo do painel, nas mensagens aos responsáveis e nos bilhetes.</p></div>
          </div>
          <div class="form-group">
            <label for="cfgEscolaMsg">Nome da escola</label>
            <input id="cfgEscolaMsg" type="text">
            <small>Como os pais conhecem a escola. Aparece no topo do painel e nas mensagens.</small>
          </div>
          <div class="form-group">
            <label for="cfgTelefone">Telefone da secretaria</label>
            <input id="cfgTelefone" type="text" placeholder="(45) 0000-0000">
            <small>Vai no texto dos avisos para a família ligar.</small>
          </div>
          <div class="form-group">
            <label for="cfgWhatsapp">WhatsApp da escola (número do bot)</label>
            <input id="cfgWhatsapp" type="text" placeholder="(45) 99999-0000">
            <small>Impresso nos bilhetes e dentro do QR. Se mudar, imprima os bilhetes de novo (os códigos continuam os mesmos).</small>
          </div>
        </div>

        <div class="config-card">
          <div class="card-cab">
            <span class="card-icone ic-ambar">🔔</span>
            <div><h3>Avisos de falta</h3><p>Quem recebe e como sai a mensagem.</p></div>
          </div>
          <div class="form-group">
            <label for="cfgCanal">Canal de envio</label>
            <select id="cfgCanal">
              <option value="dry-run">Simulação (não envia nada)</option>
              <option value="whatsapp-cloud">WhatsApp (API da Meta)</option>
              <option value="smtp">E-mail (SMTP)</option>
              <option value="webhook">Webhook</option>
            </select>
          </div>
          <div class="form-group">
            <label for="cfgFonte">Origem dos telefones dos responsáveis</label>
            <select id="cfgFonte">
              <option value="ambos">Bot do WhatsApp e planilha</option>
              <option value="cadastros">Só os cadastrados pelo bot</option>
              <option value="planilha">Só a planilha</option>
            </select>
          </div>
          <div class="form-group">
            <label for="cfgQueda">Queda mínima para avisar (pontos percentuais)</label>
            <input id="cfgQueda" type="number" min="0" max="100" step="1">
            <small>0 = avisa qualquer queda da semana anterior para esta.</small>
          </div>
          <div class="form-group">
            <label for="cfgCritica">Frequência geral crítica abaixo de (%)</label>
            <input id="cfgCritica" type="number" min="0" max="100" step="1">
            <small>Abaixo disso, a mensagem pede que a família procure a escola com urgência.</small>
          </div>
          <label class="form-check"><input type="checkbox" id="cfgConsentimento"><span>Só enviar para quem deu consentimento (LGPD)</span></label>
          <label class="form-check"><input type="checkbox" id="cfgAprovacao"><span>Cadastros pelo bot ficam pendentes até a secretaria aprovar<br><small style="color: var(--text-muted);">O bot passa a seguir essa opção depois de reiniciado.</small></span></label>
        </div>

        <div class="config-card wa-card">
          <div class="card-cab">
            <span class="card-icone ic-verde">💬</span>
            <div>
              <h3>WhatsApp (API da Meta)</h3>
              <p>Dados do app em developers.facebook.com → seu app → WhatsApp → API Setup. Ficam no arquivo .env deste computador. Use 👁️ para ver o que está salvo; campo em branco mantém o valor atual.</p>
            </div>
          </div>
          <div class="wa-partes">
            <div class="wa-parte">
              <h4>📤 Envio das mensagens</h4>
              <p>Usado pelos avisos de falta e pelas respostas do bot. Fica em WhatsApp → API Setup.</p>
              <div class="form-group">
                <label class="wa-rotulo" for="waPhoneNumberId">Phone Number ID <span class="wa-chip" id="waChip-phoneNumberId">vazio</span></label>
                <input id="waPhoneNumberId" type="text" inputmode="numeric" autocomplete="off" placeholder="ex.: 123456789012345">
                <small>Identifica o número que envia as mensagens.</small>
              </div>
              <div class="form-group">
                <label class="wa-rotulo" for="waToken">Token de acesso <span class="wa-chip" id="waChip-token">vazio</span></label>
                <div class="wa-linha">
                  <input id="waToken" type="password" autocomplete="new-password" placeholder="cole o token">
                  <button class="btn btn-outline" type="button" title="Mostrar/ocultar" onclick="mostrarCampoWa('token', this)">👁️</button>
                </div>
                <small>Use o token permanente de um System User (o temporário vence em 24 h).</small>
              </div>
              <div class="form-group">
                <label class="wa-rotulo" for="waWabaId">WhatsApp Business Account ID <span class="wa-chip" id="waChip-wabaId">vazio</span></label>
                <input id="waWabaId" type="text" inputmode="numeric" autocomplete="off" placeholder="opcional">
                <small>Opcional: serve para conferir se o modelo de mensagem foi aprovado.</small>
              </div>
            </div>

            <div class="wa-parte">
              <h4>🤖 Bot de cadastro (webhook pelo ngrok)</h4>
              <p>Para as mensagens dos pais chegarem ao bot. Na Meta: WhatsApp → Configuration → Webhook.</p>
              <div class="wa-ngrok" id="waNgrok">Verificando o ngrok...</div>
              <div class="form-group">
                <label class="wa-rotulo" for="waVerifyToken">Verify token <span class="wa-chip" id="waChip-verifyToken">vazio</span></label>
                <div class="wa-linha">
                  <input id="waVerifyToken" type="password" autocomplete="new-password" placeholder="uma senha que vocês inventam">
                  <button class="btn btn-outline" type="button" title="Mostrar/ocultar" onclick="mostrarCampoWa('verifyToken', this)">👁️</button>
                  <button class="btn btn-outline" type="button" onclick="gerarVerifyToken()">🎲 Gerar</button>
                </div>
                <small>O mesmo texto vai no campo “Verify token” do webhook, na Meta.</small>
                <div class="wa-gerado" id="waGerado">Copie e cole na Meta antes de sair desta tela: <code id="waGeradoTexto"></code></div>
              </div>
              <div class="form-group">
                <label class="wa-rotulo" for="waAppSecret">App Secret <span class="wa-chip" id="waChip-appSecret">vazio</span></label>
                <div class="wa-linha">
                  <input id="waAppSecret" type="password" autocomplete="new-password" placeholder="cole a chave secreta do app">
                  <button class="btn btn-outline" type="button" title="Mostrar/ocultar" onclick="mostrarCampoWa('appSecret', this)">👁️</button>
                </div>
                <small>App settings → Basic → App secret. O bot recusa mensagens sem essa assinatura.</small>
              </div>
            </div>
          </div>
          <div id="waErro" style="display:none; margin-bottom: 12px; color: var(--danger); font-size: 13px;"></div>
          <div style="display: flex; gap: 10px; align-items: center; flex-wrap: wrap;">
            <button class="btn btn-success" id="btnSalvarWa" type="button" onclick="salvarWhatsapp()">💾 Salvar dados do WhatsApp</button>
            <small style="color: var(--text-muted);">Depois de salvar, reinicie o bot para ele usar os dados novos (na VM: <code>systemctl --user restart costapresenca-bot</code>).</small>
          </div>
        </div>

        <div class="config-card">
          <div class="card-cab">
            <span class="card-icone ic-roxo">🖥️</span>
            <div><h3>Ações deste computador</h3><p>Funcionam apenas no computador do CostaPresença.</p></div>
          </div>
          <div class="acao-bloco">
            <label>🔑 Sessão institucional do Power BI</label>
            <small style="display: block; margin-bottom: 10px; color: var(--text-muted);">
              Abre o navegador (Edge, Chrome ou Chromium, o que houver) em <code>app.powerbi.com</code> na tela deste computador para fazer login e MFA. Quando a Microsoft perguntar <b>“Continuar conectado?”</b>, escolha <b>Sim</b> (sem isso a sessão some ao fechar a janela). Antes de fechar, abra o relatório <b>Presente Estadual</b>: o painel pega o endereço sozinho.
            </small>
            <div style="display: flex; gap: 8px; flex-wrap: wrap;">
              <button class="btn btn-primary" id="btnLoginPowerBi" type="button" onclick="entrarNoPowerBi()">🔑 Entrar no Power BI</button>
              <button class="btn btn-outline" id="btnLimparSessao" type="button" onclick="limparSessaoPowerBi()" title="Apaga o login salvo para começar do zero">🧹 Começar do zero</button>
            </div>
            <div id="statusLoginPowerBi" style="margin-top: 8px; font-size: 12.5px; color: #334155;"></div>
            <small style="display: block; margin-top: 8px; color: var(--text-muted);">A pergunta “Continuar conectado?” sumiu ou o login entra na conta errada? Use <b>Começar do zero</b> e entre de novo.</small>
          </div>
          <div class="acao-bloco">
            <label for="cfgHorarioColeta">⏰ Coleta diária automática</label>
            <small id="statusAgendamento" style="display: block; margin-bottom: 10px; color: var(--text-muted);">Verificando agendamento...</small>
            <div style="display: flex; gap: 8px; align-items: center; flex-wrap: wrap;">
              <input id="cfgHorarioColeta" type="time" value="17:30" style="width: 120px; padding: 8px 12px; border: 1px solid var(--border); border-radius: 6px; font-size: 14px;">
              <button class="btn btn-primary" id="btnAgendarColeta" type="button" onclick="agendarColetaDiaria()">⏰ Agendar coleta diária</button>
              <button class="btn btn-outline" id="btnRemoverAgendamento" type="button" onclick="desativarAgendamentoDiario()" style="display: none;">Desativar</button>
            </div>
            <small style="display: block; margin-top: 8px; color: var(--text-muted);">
              Coleta e gera a prévia sozinho todo dia (não envia mensagens automaticamente). O computador precisa estar ligado no horário.
            </small>
          </div>
        </div>

        <div class="config-card conta-card">
        <div class="card-cab">
          <span class="card-icone ic-cinza">🔒</span>
          <div><h3>Acesso ao painel</h3><p>Usuário e senha para entrar no painel. Ao salvar, quem estiver conectado em outro navegador precisa entrar de novo.</p></div>
        </div>
        <div id="contaAviso" style="display:none; margin-bottom: 14px; padding: 10px 14px; border-radius: 8px; background: #fef3c7; color: #92400e; font-size: 13px;"></div>
        <div class="conta-campos">
          <div class="form-group"><label for="contaUsuario">Usuário</label><input id="contaUsuario" type="text" autocomplete="username"></div>
          <div class="form-group">
            <label for="contaSenhaAtual">Senha atual</label>
            <input id="contaSenhaAtual" type="password" autocomplete="current-password">
            <small>Obrigatória para qualquer mudança.</small>
          </div>
          <div class="form-group">
            <label for="contaNovaSenha">Nova senha</label>
            <input id="contaNovaSenha" type="password" autocomplete="new-password">
            <small>Pelo menos 8 caracteres. Vazio = troca só o usuário.</small>
          </div>
          <div class="form-group"><label for="contaConfirma">Repita a nova senha</label><input id="contaConfirma" type="password" autocomplete="new-password"></div>
        </div>
        <div id="contaErro" style="display:none; margin-bottom: 12px; color: var(--danger); font-size: 13px;"></div>
        <button class="btn btn-primary" id="btnSalvarConta" onclick="salvarConta()">🔒 Salvar acesso</button>
        </div>
      </div>
    </section>
  </main>

  <button class="fab-config" id="fabConfig" type="button" title="Configurações" aria-label="Abrir configurações" onclick="trocarAba('aba-config')">⚙️</button>

  <!-- MODAL DE DISPARO -->
  <div class="modal-overlay" id="modalDisparo">
    <div class="modal-box">
      <h3>Confirmar Disparo de Mensagens</h3>
      <p style="font-size: 14px; margin-bottom: 16px; color: #475569;">
        Você está prestes a enviar as mensagens aos responsáveis dos alunos cuja frequência caiu nesta semana.
      </p>
      <div class="form-group">
        <label>Número para Teste Prévio (Opcional):</label>
        <input type="text" id="inputDestinoTeste" placeholder="Ex.: 45999998888 (manda apenas para este número)">
        <small style="color: #64748b; font-size: 11px;">Se preenchido, apenas 3 mensagens de teste serão enviadas para o seu celular.</small>
      </div>
      <div style="display: flex; justify-content: flex-end; gap: 10px; margin-top: 20px;">
        <button class="btn btn-outline" onclick="fecharModalDisparo()">Cancelar</button>
        <button class="btn btn-primary" id="btnConfirmarDisparo" onclick="executarDisparo()">Confirmar e Disparar</button>
      </div>
    </div>
  </div>

  <!-- MODAL DE NOVO CONTATO -->
  <div class="modal-overlay" id="modalNovoContato">
    <div class="modal-box">
      <h3>Cadastrar Contato do Responsável</h3>
      <div class="form-group">
        <label>CGM do Estudante:</label>
        <input type="text" id="cadCgm" placeholder="Ex.: 1009">
      </div>
      <div class="form-group">
        <label>Nome do Responsável (Pai/Mãe):</label>
        <input type="text" id="cadResponsavel" placeholder="Ex.: Maria de Fátima">
      </div>
      <div class="form-group">
        <label>Telefone / WhatsApp com DDD:</label>
        <input type="text" id="cadTelefone" placeholder="Ex.: (45) 99999-8888">
      </div>
      <div style="display: flex; justify-content: flex-end; gap: 10px; margin-top: 20px;">
        <button class="btn btn-outline" onclick="fecharModalNovoContato()">Cancelar</button>
        <button class="btn btn-success" onclick="salvarNovoContato()">Salvar Contato</button>
      </div>
    </div>
  </div>

  <!-- TOAST -->
  <div class="toast" id="toast"></div>

  <script>
    let previaGlobal = null;
    let toastTimer = null;

    // Sessão expirada (ou painel reiniciado): volta para a tela de login.
    const fetchOriginal = window.fetch.bind(window);
    window.fetch = async function (...args) {
      const r = await fetchOriginal(...args);
      if (r.status === 401) location.href = "/login";
      return r;
    };

    async function sair() {
      try { await fetchOriginal("/api/logout", { method: "POST" }); } catch (e) {}
      location.href = "/login";
    }

    async function carregarConta() {
      try {
        const r = await (await fetch("/api/conta")).json();
        document.getElementById("headerUsuario").innerText = r.usuario ? "👤 " + r.usuario : "";
        document.getElementById("contaUsuario").value = r.usuario || "";
        const aviso = document.getElementById("contaAviso");
        aviso.innerText = r.senhaPadrao
          ? "Você está usando a senha padrão, que está publicada no GitHub. Ela só funciona neste computador: para entrar pelo link público, troque a senha aqui."
          : r.senhaInicialNoEnv
            ? "A senha inicial ainda está escrita no arquivo .env (PAINEL_SENHA). Depois de trocar a senha aqui, apague as linhas PAINEL_USUARIO e PAINEL_SENHA de lá."
            : "";
        aviso.style.display = aviso.innerText ? "block" : "none";
        document.getElementById("avisoSenhaPadrao").style.display = r.senhaPadrao ? "flex" : "none";
      } catch (e) {
        console.error(e);
      }
    }

    async function salvarConta() {
      const erro = document.getElementById("contaErro");
      const mostrar = msg => { erro.innerText = msg || ""; erro.style.display = msg ? "block" : "none"; };
      mostrar("");
      const usuario = document.getElementById("contaUsuario").value.trim();
      const novaSenha = document.getElementById("contaNovaSenha").value;
      const confirma = document.getElementById("contaConfirma").value;
      const senhaAtual = document.getElementById("contaSenhaAtual").value;
      if (!senhaAtual) return mostrar("Digite a senha atual.");
      if (novaSenha !== confirma) return mostrar("As duas senhas novas não são iguais.");
      const btn = document.getElementById("btnSalvarConta");
      btn.disabled = true;
      try {
        const res = await fetch("/api/conta", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ usuario, novaSenha, senhaAtual })
        });
        const r = await res.json();
        if (!res.ok) return mostrar(r.erro);
        for (const id of ["contaNovaSenha", "contaConfirma", "contaSenhaAtual"]) document.getElementById(id).value = "";
        toast(novaSenha ? "Usuário e senha atualizados." : "Usuário atualizado.");
        carregarConta();
      } catch (e) {
        mostrar("Não foi possível salvar: " + e.message);
      } finally {
        btn.disabled = false;
      }
    }

    function toast(msg, duracao = 4500) {
      const t = document.getElementById("toast");
      t.innerText = msg;
      t.style.display = "block";
      if (toastTimer) clearTimeout(toastTimer);
      toastTimer = setTimeout(() => { t.style.display = "none"; }, duracao);
    }

    function trocarAba(abaId) {
      document.querySelectorAll(".tab-content").forEach(el => el.classList.remove("active"));
      document.querySelectorAll(".nav-btn").forEach(el => el.classList.remove("active"));
      document.getElementById(abaId).classList.add("active");
      const botaoAba = document.querySelector('.nav-btn[data-aba="' + abaId + '"]');
      if (botaoAba) botaoAba.classList.add("active");
      document.getElementById("fabConfig").style.display = abaId === "aba-config" ? "none" : "flex";
      window.scrollTo({ top: 0, behavior: "smooth" });
      if (abaId === "aba-busca-ativa") carregarBuscaAtiva();
      if (abaId === "aba-historico") carregarHistorico();
      if (abaId === "aba-bilhetes") carregarBilhetes();
      if (abaId === "aba-config") { carregarConfig(); carregarConta(); carregarWhatsapp(); }
    }

    // Confere antes se há o que imprimir, para não abrir uma aba vazia ou com erro.
    async function emitirFichaConselho() {
      try {
        const res = await fetch("/api/conselho-tutelar/resumo");
        const r = await res.json();
        if (!res.ok) { toast("Não foi possível conferir os dados: " + (r.erro || res.status), 7000); return; }
        if (!r.dadosPresentes) {
          toast("Ainda não há coleta do Power BI. Clique em “🔄 Atualizar dados” e emita a ficha quando terminar.", 8000);
          return;
        }
        if (r.totalCasos === 0) {
          toast("Nenhum aluno precisa de ficha do Conselho Tutelar na última coleta (frequência geral abaixo de " + r.limite + "%).", 8000);
          return;
        }
        if (!window.open("/conselho-tutelar", "_blank")) location.href = "/conselho-tutelar";
      } catch (e) {
        toast("Não foi possível conferir os dados: " + e.message, 7000);
      }
    }

    function irParaConta() {
      trocarAba("aba-config");
      setTimeout(() => {
        const campo = document.getElementById("contaNovaSenha");
        campo.scrollIntoView({ behavior: "smooth", block: "center" });
        campo.focus({ preventScroll: true });
      }, 400);
    }

    const CAMPOS_CONFIG = {
      cfgEscolaNome: ["powerbi", "escolaNome"], cfgNre: ["powerbi", "nre"], cfgMunicipio: ["powerbi", "municipio"],
      cfgEscolaMsg: ["escola", "nome"], cfgTelefone: ["escola", "telefoneContato"], cfgWhatsapp: ["escola", "numeroWhatsappEscola"],
      cfgCanal: ["avisos", "canal"], cfgFonte: ["avisos", "fonteContatos"]
    };

    function mostrarErroConfig(msg) {
      const el = document.getElementById("configErro");
      el.innerText = msg || "";
      el.style.display = msg ? "block" : "none";
    }

    function itemSituacao(ok, texto) {
      const li = document.createElement("li");
      li.className = ok ? "ok" : "pendente";
      const icone = document.createElement("span");
      icone.className = "sit-ic";
      icone.innerText = ok ? "✓" : "!";
      const descricao = document.createElement("span");
      descricao.innerText = texto;
      li.append(icone, descricao);
      return li;
    }

    // Resume a verificação no topo da aba: verde se tudo ok, âmbar se falta algo.
    // A lista começa fechada: só o resumo numa linha; a seta abre os itens.
    function alternarVerificacao(abrir) {
      const caixa = document.getElementById("cfgVerificacao");
      const aberta = typeof abrir === "boolean" ? abrir : !caixa.classList.contains("aberta");
      caixa.classList.toggle("aberta", aberta);
      document.getElementById("cfgVerifCab").setAttribute("aria-expanded", String(aberta));
      document.getElementById("cfgVerifDica").innerText = aberta
        ? "Só consulta. Senhas e tokens continuam no arquivo .env e nunca aparecem aqui."
        : "Clique para ver os detalhes.";
    }

    function atualizarVerificacao(bloqueada) {
      const caixa = document.getElementById("cfgVerificacao");
      const aberta = caixa.classList.contains("aberta");
      const titulo = document.getElementById("cfgVerifTitulo");
      const icone = document.getElementById("cfgVerifIcone");
      const placar = document.getElementById("cfgVerifPlacar");
      if (bloqueada) {
        caixa.className = "verificacao";
        icone.innerText = "🔒";
        titulo.innerText = "A verificação só aparece no computador do CostaPresença";
        placar.innerText = "";
        document.getElementById("cfgSituacao").innerHTML = "";
        document.getElementById("cfgVerifCab").disabled = true;
        document.getElementById("cfgVerifDica").innerText = "";
        return;
      }
      document.getElementById("cfgVerifCab").disabled = false;
      const ok = document.querySelectorAll("#cfgSituacao li.ok").length;
      const pendentes = document.querySelectorAll("#cfgSituacao li.pendente").length;
      caixa.className = "verificacao " + (pendentes === 0 ? "ok" : "pendente") + (aberta ? " aberta" : "");
      alternarVerificacao(aberta);
      icone.innerText = pendentes === 0 ? "✅" : "⚠️";
      titulo.innerText = pendentes === 0
        ? "Tudo pronto neste computador"
        : pendentes + (pendentes === 1 ? " item precisa" : " itens precisam") + " de atenção";
      placar.innerText = ok + " de " + (ok + pendentes) + " ok";
    }

    async function carregarConfig() {
      mostrarErroConfig("");
      try {
        const res = await fetch("/api/configuracoes", { headers: { "X-CostaPresenca": "painel" } });
        const r = await res.json();
        if (!res.ok) { mostrarErroConfig(r.erro); atualizarVerificacao(true); return; }
        const v = r.valores;
        for (const [id, [grupo, campo]] of Object.entries(CAMPOS_CONFIG)) document.getElementById(id).value = v[grupo][campo];
        document.getElementById("cfgAno").value = v.powerbi.anoLetivo;
        document.getElementById("cfgPresenteUrl").value = v.powerbi.presente.url;
        document.getElementById("cfgPresenteNome").value = v.powerbi.presente.nome;
        document.getElementById("cfgColetaGenerica").checked = v.powerbi.presente.coletaGenerica;
        document.getElementById("cfgAprendizagemUrl").value = v.powerbi.aprendizagem.url;
        document.getElementById("cfgAprendizagemNome").value = v.powerbi.aprendizagem.nome;
        document.getElementById("cfgQueda").value = v.avisos.quedaMinimaPontos;
        document.getElementById("cfgCritica").value = v.avisos.presencaGeralCriticaAbaixoDe;
        document.getElementById("cfgConsentimento").checked = v.avisos.exigirConsentimento;
        document.getElementById("cfgAprovacao").checked = v.avisos.aprovacaoManual;

        const s = r.situacao;
        const ul = document.getElementById("cfgSituacao");
        ul.innerHTML = "";
        ul.appendChild(itemSituacao(s.loginPowerBi, s.loginPowerBi ? "Login do Power BI feito neste computador" : "Falta o login do Power BI: clique em “Entrar no Power BI” abaixo"));
        ul.appendChild(itemSituacao(Boolean(v.powerbi.presente.url), v.powerbi.presente.url ? "Endereço do relatório Presente Estadual preenchido" : "Falta o endereço do relatório Presente Estadual (sem ele a coleta fica desligada)"));
        ul.appendChild(itemSituacao(s.arquivos.env, s.arquivos.env ? "Arquivo .env encontrado" : "Arquivo .env não encontrado"));
        for (const [nome, ok] of Object.entries(s.segredos)) ul.appendChild(itemSituacao(ok, nome + (ok ? " preenchido" : " vazio no .env")));
        ul.appendChild(itemSituacao(s.ngrok, s.ngrok ? "ngrok encontrado (o bot recebe mensagens)" : "ngrok não encontrado: só é preciso no computador que roda o bot"));
        if (v.avisos.canal === "whatsapp-cloud" && !Object.values(s.segredos).every(Boolean)) {
          ul.appendChild(itemSituacao(false, "O canal WhatsApp está escolhido, mas falta preencher variáveis no .env"));
        }
        await carregarSistema(ul);
        atualizarVerificacao(false);
      } catch (e) {
        mostrarErroConfig("Não foi possível carregar as configurações: " + e.message);
      }
    }

    let timerLoginPowerBi = null;

    function atualizarStatusLoginUi(info) {
      const el = document.getElementById("statusLoginPowerBi");
      const btn = document.getElementById("btnLoginPowerBi");
      if (!el || !btn || !info) return;
      if (info.status === "aberto") {
        btn.disabled = true;
        btn.innerText = "⏳ Aguardando login no navegador...";
        el.style.color = "#1e40af";
        el.innerText = info.mensagem;
      } else if (info.status === "concluido") {
        btn.disabled = false;
        btn.innerText = "🔑 Entrar no Power BI";
        el.style.color = "#15803d";
        el.innerText = "✅ " + info.mensagem;
      } else if (info.status === "erro") {
        btn.disabled = false;
        btn.innerText = "🔑 Entrar no Power BI";
        el.style.color = "#b91c1c";
        el.innerText = "⚠️ " + info.mensagem;
      } else {
        btn.disabled = false;
        btn.innerText = "🔑 Entrar no Power BI";
        el.innerText = "";
      }
    }

    async function carregarSistema(ulSituacao) {
      try {
        const res = await fetch("/api/sistema/estado", { headers: { "X-CostaPresenca": "painel" } });
        if (!res.ok) return;
        const r = await res.json();
        const ag = r.agendamento;
        const stAg = document.getElementById("statusAgendamento");
        const inpHora = document.getElementById("cfgHorarioColeta");
        const btnAg = document.getElementById("btnAgendarColeta");
        const btnRem = document.getElementById("btnRemoverAgendamento");

        if (ag && stAg) {
          if (!ag.suportado) {
            stAg.innerText = "Agendamento pelo painel indisponível neste sistema.";
            if (btnAg) btnAg.disabled = true;
            if (btnRem) btnRem.style.display = "none";
          } else if (ag.ativo) {
            const horaTxt = ag.horario || "horário configurado";
            if (ag.horario && inpHora) inpHora.value = ag.horario;
            if (ag.desatualizado) {
              stAg.innerText = "⚠️ Tarefa antiga (" + horaTxt + ") aponta para um script antigo. Clique em Agendar para atualizar.";
              stAg.style.color = "#b45309";
            } else {
              stAg.innerText = "✅ Ativa: coleta diária agendada para as " + horaTxt + ".";
              stAg.style.color = "#15803d";
            }
            if (btnRem) btnRem.style.display = "inline-flex";
          } else {
            stAg.innerText = "Nenhuma coleta diária agendada ainda.";
            stAg.style.color = "#64748b";
            if (btnRem) btnRem.style.display = "none";
          }

          if (ulSituacao && ag.suportado) {
            if (ag.ativo && !ag.desatualizado) {
              ulSituacao.appendChild(itemSituacao(true, "Coleta diária agendada para as " + (ag.horario || "?") ));
            } else if (ag.ativo && ag.desatualizado) {
              ulSituacao.appendChild(itemSituacao(false, "Tarefa agendada antiga: clique em “Agendar coleta diária” abaixo para atualizar"));
            } else {
              ulSituacao.appendChild(itemSituacao(false, "Coleta diária não agendada (configure abaixo se desejar)"));
            }
          }
        }

        atualizarStatusLoginUi(r.loginPowerBi);
        if (r.loginPowerBi && r.loginPowerBi.status === "aberto") {
          iniciarAcompanhamentoLogin();
        }
      } catch (e) {
        console.error(e);
      }
    }

    function iniciarAcompanhamentoLogin() {
      if (timerLoginPowerBi) return;
      timerLoginPowerBi = setInterval(async () => {
        try {
          const res = await fetch("/api/sistema/estado", { headers: { "X-CostaPresenca": "painel" } });
          if (!res.ok) return;
          const r = await res.json();
          atualizarStatusLoginUi(r.loginPowerBi);
          if (!r.loginPowerBi || r.loginPowerBi.status !== "aberto") {
            clearInterval(timerLoginPowerBi);
            timerLoginPowerBi = null;
            if (r.loginPowerBi && r.loginPowerBi.status === "concluido") {
              toast("Sessão institucional do Power BI salva com sucesso!", 6000);
              carregarConfig();
            } else if (r.loginPowerBi && r.loginPowerBi.status === "erro") {
              toast(r.loginPowerBi.mensagem, 9000);
            }
          }
        } catch {}
      }, 2000);
    }

    async function entrarNoPowerBi() {
      mostrarErroConfig("");
      toast("Abrindo o navegador em app.powerbi.com...", 6000);
      try {
        const res = await fetch("/api/sistema/login-powerbi", {
          method: "POST",
          headers: { "X-CostaPresenca": "painel" }
        });
        const r = await res.json();
        if (!res.ok) {
          toast("Erro: " + (r.erro || "Não foi possível abrir o navegador."), 8000);
          mostrarErroConfig(r.erro || "Não foi possível abrir o navegador.");
          return;
        }
        atualizarStatusLoginUi(r.loginPowerBi);
        toast("Navegador aberto! Faça o login + MFA, em “Continuar conectado?” escolha Sim, abra o relatório Presente Estadual e feche a janela.", 12000);
        iniciarAcompanhamentoLogin();
      } catch (e) {
        toast("Erro ao iniciar login do Power BI: " + e.message, 8000);
      }
    }

    // ---------- WhatsApp (.env) ----------
    const CAMPOS_WA = { phoneNumberId: "waPhoneNumberId", wabaId: "waWabaId", token: "waToken", appSecret: "waAppSecret", verifyToken: "waVerifyToken" };

    function mostrarEstadoWa(campos) {
      for (const [campo, id] of Object.entries(CAMPOS_WA)) {
        const info = campos[campo];
        if (!info) continue;
        const chip = document.getElementById("waChip-" + campo);
        chip.innerText = info.preenchido ? "preenchido" : "vazio";
        chip.className = "wa-chip" + (info.preenchido ? " ok" : "");
        const input = document.getElementById(id);
        if (info.valor !== undefined) input.value = info.valor;
        else {
          input.value = "";
          input.placeholder = info.preenchido ? "•••••••• (salvo; deixe em branco para manter)" : input.dataset.placeholderOriginal || input.placeholder;
        }
      }
    }

    async function carregarWhatsapp() {
      for (const id of Object.values(CAMPOS_WA)) {
        const el = document.getElementById(id);
        if (!el.dataset.placeholderOriginal) el.dataset.placeholderOriginal = el.placeholder;
      }
      try {
        const res = await fetch("/api/configuracoes/whatsapp", { headers: { "X-CostaPresenca": "painel" } });
        if (!res.ok) return;
        const r = await res.json();
        mostrarEstadoWa(r.campos);
        mostrarNgrok(r.ngrok);
      } catch (e) {}
    }

    async function mostrarCampoWa(campo, botao) {
      const el = document.getElementById(CAMPOS_WA[campo]);
      if (el.type === "text") { el.type = "password"; botao.innerText = "👁️"; return; }
      const salvo = document.getElementById("waChip-" + campo).classList.contains("ok");
      if (!el.value && salvo) {
        try {
          const res = await fetch("/api/configuracoes/whatsapp/revelar", {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-CostaPresenca": "painel" },
            body: JSON.stringify({ campo: campo })
          });
          const r = await res.json();
          if (!res.ok) { toast(r.erro || "Não foi possível mostrar o valor."); return; }
          el.value = r.valor;
        } catch (e) { toast("Não foi possível mostrar o valor."); return; }
      }
      el.type = "text";
      botao.innerText = "🙈";
    }

    function mostrarNgrok(n) {
      const caixa = document.getElementById("waNgrok");
      if (!n) return;
      caixa.className = "wa-ngrok" + (n.url ? " ok" : "");
      if (n.url) {
        caixa.innerHTML = "✓ ngrok ligado. Endereço do webhook para colar na Meta (Callback URL):<br><code></code> " +
          "<button class='btn btn-outline' type='button' style='padding: 2px 8px; font-size: 12px; margin-left: 4px;'>📋 Copiar</button>";
        const endereco = n.url + "/webhook";
        caixa.querySelector("code").innerText = endereco;
        caixa.querySelector("button").onclick = () => navigator.clipboard.writeText(endereco).then(() => toast("Endereço copiado."));
      } else if (n.ligado) {
        caixa.innerText = "! O ngrok está rodando, mas sem túnel para o bot. Feche-o e abra o painel de novo.";
      } else if (n.instalado) {
        caixa.innerText = "! O ngrok está instalado, mas desligado. Ele liga junto com o painel (CostaPresenca.bat ou, na VM, o serviço costapresenca-ngrok).";
      } else {
        caixa.innerText = "! ngrok não encontrado neste computador: sem ele as mensagens dos pais não chegam ao bot. Veja o guia de instalação.";
      }
    }

    function gerarVerifyToken() {
      const bytes = new Uint8Array(18);
      crypto.getRandomValues(bytes);
      const texto = Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
      const el = document.getElementById("waVerifyToken");
      el.value = texto;
      el.type = "text";
      document.getElementById("waGeradoTexto").innerText = texto;
      document.getElementById("waGerado").style.display = "block";
    }

    async function salvarWhatsapp() {
      const erro = document.getElementById("waErro");
      const mostrar = msg => { erro.innerText = msg || ""; erro.style.display = msg ? "block" : "none"; };
      mostrar("");
      const dados = {};
      for (const [campo, id] of Object.entries(CAMPOS_WA)) dados[campo] = document.getElementById(id).value.trim();
      // IDs aparecem preenchidos: apagar o texto de um deles quer dizer esvaziar.
      dados.apagar = ["phoneNumberId", "wabaId"].filter(c => !dados[c] && document.getElementById("waChip-" + c).classList.contains("ok"));
      const btn = document.getElementById("btnSalvarWa");
      btn.disabled = true;
      try {
        const res = await fetch("/api/configuracoes/whatsapp", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-CostaPresenca": "painel" },
          body: JSON.stringify(dados)
        });
        const r = await res.json();
        if (!res.ok) { mostrar(r.erro); return; }
        for (const id of ["waToken", "waAppSecret", "waVerifyToken"]) document.getElementById(id).type = "password";
        document.querySelectorAll(".wa-linha button[title]").forEach(b => { b.innerText = "👁️"; });
        document.getElementById("waGerado").style.display = "none";
        mostrarEstadoWa(r.campos);
        toast(r.alterados.length ? "WhatsApp salvo: " + r.alterados.join(", ") + ". Reinicie o bot." : "Nada mudou.", 7000);
        carregarConfig();
      } catch (e) {
        mostrar("Não foi possível salvar: " + e.message);
      } finally {
        btn.disabled = false;
      }
    }

    async function limparSessaoPowerBi() {
      if (!confirm("Apagar o login do Power BI salvo neste computador?\\n\\nDepois é só clicar em “Entrar no Power BI” e entrar de novo (escolha Sim em “Continuar conectado?”). Os dados coletados não são apagados.")) return;
      mostrarErroConfig("");
      try {
        const res = await fetch("/api/sistema/limpar-sessao", { method: "POST", headers: { "X-CostaPresenca": "painel" } });
        const r = await res.json();
        if (!res.ok) { mostrarErroConfig(r.erro); toast("⚠️ " + r.erro, 9000); return; }
        toast(r.mensagem, 9000);
        carregarConfig();
      } catch (e) {
        mostrarErroConfig("Erro ao apagar o login: " + e.message);
      }
    }

    async function agendarColetaDiaria() {
      mostrarErroConfig("");
      const horario = (document.getElementById("cfgHorarioColeta").value || "").trim();
      const btn = document.getElementById("btnAgendarColeta");
      btn.disabled = true;
      try {
        const res = await fetch("/api/sistema/agendamento", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-CostaPresenca": "painel" },
          body: JSON.stringify({ horario })
        });
        const r = await res.json();
        if (!res.ok) {
          mostrarErroConfig(r.erro || "Não foi possível agendar.");
          toast("Erro: " + (r.erro || "Não foi possível agendar."), 9000);
          return;
        }
        toast(r.mensagem || "Coleta diária agendada!", 6000);
        carregarConfig();
      } catch (e) {
        mostrarErroConfig("Erro ao agendar coleta: " + e.message);
      } finally {
        btn.disabled = false;
      }
    }

    async function desativarAgendamentoDiario() {
      if (!confirm("Desativar a coleta diária automática?")) return;
      mostrarErroConfig("");
      const btn = document.getElementById("btnRemoverAgendamento");
      btn.disabled = true;
      try {
        const res = await fetch("/api/sistema/agendamento/remover", {
          method: "POST",
          headers: { "X-CostaPresenca": "painel" }
        });
        const r = await res.json();
        if (!res.ok) {
          mostrarErroConfig(r.erro || "Não foi possível desativar o agendamento.");
          return;
        }
        toast(r.mensagem || "Agendamento desativado.", 6000);
        carregarConfig();
      } catch (e) {
        mostrarErroConfig("Erro ao desativar agendamento: " + e.message);
      } finally {
        btn.disabled = false;
      }
    }

    async function salvarConfig() {
      mostrarErroConfig("");
      const val = id => document.getElementById(id).value;
      const dados = { powerbi: { presente: {}, aprendizagem: {} }, escola: {}, avisos: {} };
      for (const [id, [grupo, campo]] of Object.entries(CAMPOS_CONFIG)) dados[grupo][campo] = val(id);
      dados.powerbi.anoLetivo = Number(val("cfgAno"));
      dados.powerbi.presente = { url: val("cfgPresenteUrl"), nome: val("cfgPresenteNome"), coletaGenerica: document.getElementById("cfgColetaGenerica").checked };
      dados.powerbi.aprendizagem = { url: val("cfgAprendizagemUrl"), nome: val("cfgAprendizagemNome") };
      dados.avisos.quedaMinimaPontos = Number(val("cfgQueda"));
      dados.avisos.presencaGeralCriticaAbaixoDe = Number(val("cfgCritica"));
      dados.avisos.exigirConsentimento = document.getElementById("cfgConsentimento").checked;
      dados.avisos.aprovacaoManual = document.getElementById("cfgAprovacao").checked;
      if (dados.avisos.canal !== "dry-run" && !confirm("Com este canal, o botão de disparo passa a enviar mensagens de verdade. Salvar mesmo assim?")) return;

      const btn = document.getElementById("btnSalvarConfig");
      btn.disabled = true;
      try {
        const res = await fetch("/api/configuracoes", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-CostaPresenca": "painel" },
          body: JSON.stringify(dados)
        });
        const r = await res.json();
        if (!res.ok) {
          mostrarErroConfig(r.erro);
          toast("Não foi salvo: " + r.erro, 9000);
          document.getElementById("configErro").scrollIntoView({ behavior: "smooth", block: "center" });
          return;
        }
        toast(r.alterados.length ? "Salvo: " + r.alterados.join(", ") : "Nada mudou.");
        carregarStatus();
        carregarConfig();
      } catch (e) {
        mostrarErroConfig("Não foi possível salvar: " + e.message);
      } finally {
        btn.disabled = false;
      }
    }

    async function carregarBilhetes() {
      try {
        const r = await (await fetch("/api/cadastro/resumo")).json();
        const aviso = document.getElementById("bilhetesAviso");
        const avisos = [];
        if (r.semListaDeAlunos) avisos.push("Ainda não há lista de alunos: ela vem da coleta do Power BI. Rode a coleta (CostaPresenca.bat no Windows, ./costapresenca.sh no Linux) ou aguarde a coleta agendada.");
        if (!r.numeroWhatsappEscola) avisos.push("O número do WhatsApp da escola não está configurado: os bilhetes sairão sem QR code.");
        aviso.innerText = avisos.join(" ");
        aviso.style.display = avisos.length ? "block" : "none";
        document.getElementById("bilCobertos").innerText = r.semListaDeAlunos ? r.alunosCobertos : r.alunosCobertos + " de " + r.alunos;
        document.getElementById("bilPercentual").innerText = r.alunos ? Math.round(100 * r.alunosCobertos / r.alunos) + "% dos alunos recebem avisos" : "recebendo avisos pelo WhatsApp";
        document.getElementById("bilResponsaveis").innerText = r.responsaveisAtivos;
        document.getElementById("bilNumero").innerText = r.numeroWhatsappEscola || "não configurado";
        const sel = document.getElementById("bilTurma");
        const atual = sel.value;
        sel.innerHTML = '<option value="">Todas as turmas</option>' + r.turmas.map(t => '<option>' + t.replace(/</g, "&lt;") + '</option>').join("");
        sel.value = atual;
      } catch (e) {
        console.error(e);
      }
    }

    function abrirBilhetes() {
      const q = new URLSearchParams();
      const turma = document.getElementById("bilTurma").value;
      if (turma) q.set("turma", turma);
      if (document.getElementById("bilSemCadastro").checked) q.set("semCadastro", "1");
      window.open("/bilhetes" + (q.toString() ? "?" + q : ""), "_blank");
    }

    async function carregarStatus() {
      try {
        const res = await fetch("/api/status");
        const s = await res.json();
        // O modelo vem com um texto de exemplo no nome: até alguém preencher, fica o nome do sistema.
        const nomeEscola = (s.escola || "").trim();
        const nomeValido = nomeEscola && !/como os pais conhecem/i.test(nomeEscola);
        document.getElementById("headerEscola").innerText = nomeValido ? nomeEscola : "CostaPresença";
        document.getElementById("headerSub").innerText = nomeValido
          ? "CostaPresença · Painel da secretaria"
          : "Painel da secretaria · defina o nome da escola em ⚙️ Configurações";
        document.getElementById("headerCanal").innerText = "Canal: " + s.canal;
        document.getElementById("cardTotalAlunos").innerText = s.totalAlunos || 0;
        document.getElementById("cardDataColeta").innerText = "Atualizado em: " + s.dataUltimaColeta;
      } catch (e) {
        console.error(e);
      }
    }

    async function recarregarPrevia() {
      try {
        const res = await fetch("/api/previa");
        const p = await res.json();
        previaGlobal = p;

        document.getElementById("cardFaltasSemana").innerText = p.totalFaltas || 0;
        document.getElementById("cardCriticos").innerText = p.criticosQtd || 0;
        document.getElementById("cardProntos").innerText = p.prontosQtd || 0;
        document.getElementById("rotuloSemana").innerText = "Semana: " + (p.semana || "");

        const tbody = document.getElementById("corpoTabelaPrevia");
        if (!p.itens || p.itens.length === 0) {
          tbody.innerHTML = '<tr><td colspan="11" style="text-align: center; padding: 20px;">Nenhuma queda de frequência na semana selecionada.</td></tr>';
          return;
        }

        tbody.innerHTML = p.itens.map(i => {
          const tagTipo = i.tipo === "critica" ? '<span class="tag tag-critica">Crítica (&lt;75%)</span>' : '<span class="tag tag-falta">Falta</span>';
          const tagStatus = i.status === "pronto" 
            ? '<span class="tag tag-pronto">Pronto</span>' 
            : i.status === "sem-contato"
            ? '<span class="tag tag-sem-contato">Sem Contato</span>'
            : '<span class="tag tag-sem-consent">' + i.status + '</span>';

          return \`
            <tr>
              <td>\${tagStatus}</td>
              <td>\${tagTipo}</td>
              <td><strong>\${i.aluno}</strong><br><small style="color: #64748b;">CGM: \${i.cgm}</small></td>
              <td>\${i.turma}</td>
              <td style="color: #64748b;">\${i.presencaSemanaAnterior}</td>
              <td style="font-weight: 700;">\${i.presencaSemana}</td>
              <td style="font-weight: 700; color: #b45309;">\${i.quedaSemana}</td>
              <td style="font-weight: 700; color: \${i.tipo === "critica" ? "#b91c1c" : "inherit"};">\${i.presencaGeral}</td>
              <td>\${i.responsavel}</td>
              <td>\${i.destinoMascarado}</td>
              <td>
                <button class="btn btn-outline" style="padding: 4px 8px; font-size: 12px;" onclick="verMensagem('\${i.cgm}')">👁️ Ver Texto</button>
              </td>
            </tr>
          \`;
        }).join("");

        // Atualiza tabela de pendentes
        const semCont = p.itens.filter(x => x.status === "sem-contato");
        const tbodyPend = document.getElementById("corpoTabelaContatosPendentes");
        if (semCont.length === 0) {
          tbodyPend.innerHTML = '<tr><td colspan="6" style="text-align: center; padding: 20px;">Todos os alunos com queda de frequência já possuem contato cadastrado!</td></tr>';
        } else {
          tbodyPend.innerHTML = semCont.map(x => \`
            <tr>
              <td><strong>\${x.cgm}</strong></td>
              <td>\${x.aluno}</td>
              <td>\${x.turma}</td>
              <td>\${x.presencaSemana}</td>
              <td><span class="tag tag-sem-contato">Sem Telefone</span></td>
              <td>
                <button class="btn btn-primary" style="padding: 4px 10px; font-size: 12px;" onclick="preencherCadastro('\${x.cgm}')">➕ Cadastrar Fone</button>
              </td>
            </tr>
          \`).join("");
        }

      } catch (e) {
        toast("Erro ao carregar prévia: " + e.message);
      }
    }

    async function carregarBuscaAtiva() {
      try {
        const res = await fetch("/api/busca-ativa");
        const d = await res.json();
        const tbody = document.getElementById("corpoTabelaBuscaAtiva");
        if (!d.alunos || d.alunos.length === 0) {
          tbody.innerHTML = '<tr><td colspan="6" style="text-align: center; padding: 20px;">Nenhum estudante em busca ativa.</td></tr>';
          return;
        }
        tbody.innerHTML = d.alunos.map(a => \`
          <tr>
            <td><strong>\${a.nome}</strong></td>
            <td>\${a.cgm}</td>
            <td>\${a.turmas.join(", ")}</td>
            <td style="font-weight: 800; color: #b91c1c;">\${a.presencaGeral ? (a.presencaGeral + "%") : "-"}</td>
            <td>\${a.motivos.join("<br>")}</td>
            <td style="font-size: 12px;">\${a.responsaveis || "Nenhum"}</td>
          </tr>
        \`).join("");
      } catch (e) {
        console.error(e);
      }
    }

    async function carregarHistorico() {
      try {
        const res = await fetch("/api/historico");
        const d = await res.json();
        const tbody = document.getElementById("corpoTabelaHistorico");
        if (!d.execucoes || d.execucoes.length === 0) {
          tbody.innerHTML = '<tr><td colspan="6" style="text-align: center; padding: 20px;">Nenhum histórico registrado ainda.</td></tr>';
          return;
        }
        tbody.innerHTML = d.execucoes.map(e => \`
          <tr>
            <td>\${new Date(e.timestamp).toLocaleString("pt-BR")}</td>
            <td><strong>\${e.canal}</strong></td>
            <td>\${e.semana}</td>
            <td style="color: #15803d; font-weight: 700;">\${e.enviados}</td>
            <td style="color: #b91c1c; font-weight: 700;">\${e.falhas}</td>
            <td>\${e.teste ? '<span class="tag tag-falta">Teste</span>' : '<span class="tag tag-pronto">Produção</span>'}</td>
          </tr>
        \`).join("");
      } catch (e) {
        console.error(e);
      }
    }

    function verMensagem(cgm) {
      if (!previaGlobal) return;
      const item = previaGlobal.itens.find(x => x.cgm === cgm);
      if (!item) return;
      alert("MENSAGEM AO RESPONSÁVEL (" + item.aluno + "):\\n\\n" + item.mensagem);
    }

    function abrirModalDisparo() { document.getElementById("modalDisparo").classList.add("active"); }
    function fecharModalDisparo() { document.getElementById("modalDisparo").classList.remove("active"); }

    async function executarDisparo() {
      const btn = document.getElementById("btnConfirmarDisparo");
      const destinoTeste = document.getElementById("inputDestinoTeste").value.trim();
      if (btn) {
        btn.disabled = true;
        btn.innerText = "Enviando...";
      }
      fecharModalDisparo();
      toast("Disparando notificações... Aguarde.", 15000);
      try {
        const res = await fetch("/api/notificar/executar", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ destinoTeste })
        });
        const r = await res.json();
        if (r.sucesso) {
          if (r.falhas > 0) {
            const primeiroErro = (r.resultados || []).find(x => x.erro)?.erro || "Verifique credenciais/template.";
            toast("Concluído com falhas: " + r.enviados + " enviadas, " + r.falhas + " falhas (" + r.canal + "). Motivo: " + primeiroErro, 10000);
          } else {
            toast("Concluído: " + r.enviados + " enviada(s), 0 falhas (" + r.canal + ").", 6000);
          }
          recarregarPrevia();
          carregarHistorico();
        } else {
          toast("Erro: " + (r.erro || "Falha"), 9000);
        }
      } catch (e) {
        toast("Erro ao disparar: " + e.message, 9000);
      } finally {
        if (btn) {
          btn.disabled = false;
          btn.innerText = "Confirmar e Disparar";
        }
      }
    }

    function abrirModalNovoContato() { document.getElementById("modalNovoContato").classList.add("active"); }
    function fecharModalNovoContato() { document.getElementById("modalNovoContato").classList.remove("active"); }

    function preencherCadastro(cgm) {
      document.getElementById("cadCgm").value = cgm;
      abrirModalNovoContato();
    }

    async function salvarNovoContato() {
      const cgm = document.getElementById("cadCgm").value.trim();
      const responsavel = document.getElementById("cadResponsavel").value.trim();
      const telefone = document.getElementById("cadTelefone").value.trim();

      if (!cgm || !responsavel || !telefone) {
        alert("Preencha todos os campos.");
        return;
      }

      try {
        const res = await fetch("/api/contatos/salvar", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ cgm, responsavel, telefone })
        });
        const r = await res.json();
        if (r.sucesso) {
          toast(r.mensagem);
          fecharModalNovoContato();
          document.getElementById("cadCgm").value = "";
          document.getElementById("cadResponsavel").value = "";
          document.getElementById("cadTelefone").value = "";
          recarregarPrevia();
        } else {
          alert("Erro: " + r.erro);
        }
      } catch (e) {
        alert("Erro: " + e.message);
      }
    }

    // ---------- Atualizar dados (coleta no Power BI + consolidação + prévia) ----------
    let timerColeta = null;

    function mostrarColeta(c) {
      const caixa = document.getElementById("coletaAndamento");
      if (!c || c.status === "ocioso") return;
      const rodando = c.status === "rodando";
      caixa.style.display = "block";
      caixa.className = "coleta-andamento" + (c.status === "concluido" ? " ok" : c.status === "erro" ? " erro" : "");
      document.getElementById("coletaGirando").style.display = rodando ? "block" : "none";
      document.getElementById("coletaFechar").style.display = rodando ? "none" : "inline-flex";
      const pediuLogin = c.status === "erro" && /pediu login/.test(c.mensagem || "");
      document.getElementById("coletaLogin").style.display = pediuLogin ? "inline-flex" : "none";
      document.getElementById("coletaFechar").style.marginLeft = pediuLogin ? "0" : "auto";
      document.getElementById("coletaTitulo").innerText = rodando
        ? "Atualizando os dados do Power BI..."
        : (c.status === "concluido" ? "✅ " : "⚠️ ") + c.mensagem;
      document.getElementById("coletaEtapa").innerText = rodando ? (c.etapa + " · " + c.mensagem) : "";
      document.getElementById("coletaLinhas").innerText = (c.linhas || []).join("\\n");
      document.querySelectorAll(".btn-atualizar-dados").forEach(b => {
        b.disabled = rodando;
        b.innerText = rodando ? "⏳ Atualizando..." : "🔄 Atualizar dados";
      });
    }

    function acompanharColeta() {
      if (timerColeta) return;
      timerColeta = setInterval(async () => {
        try {
          const r = await (await fetch("/api/sistema/coleta")).json();
          mostrarColeta(r.coleta);
          if (r.coleta.status !== "rodando") {
            clearInterval(timerColeta);
            timerColeta = null;
            toast(r.coleta.mensagem, 8000);
            carregarStatus();
            recarregarPrevia();
          }
        } catch (e) {}
      }, 3000);
    }

    async function atualizarDados() {
      if (!confirm("Buscar agora os dados mais recentes no Power BI?\\n\\nLeva alguns minutos e não envia nenhuma mensagem: só atualiza os números e a prévia.")) return;
      try {
        const res = await fetch("/api/sistema/coleta", { method: "POST", headers: { "X-CostaPresenca": "painel" } });
        const r = await res.json();
        if (!res.ok) { toast("⚠️ " + (r.erro || "Não foi possível atualizar."), 10000); return; }
        mostrarColeta(r.coleta);
        acompanharColeta();
      } catch (e) {
        toast("Erro ao iniciar a atualização: " + e.message, 8000);
      }
    }

    async function verificarColetaEmAndamento() {
      try {
        const r = await (await fetch("/api/sistema/coleta")).json();
        if (r.coleta && r.coleta.status === "rodando") { mostrarColeta(r.coleta); acompanharColeta(); }
      } catch (e) {}
    }

    carregarConta();
    carregarStatus();
    recarregarPrevia();
    verificarColetaEmAndamento();
  </script>
</body>
</html>`;
}

// PAINEL_HOST=127.0.0.1 deixa o painel visível só dentro do próprio computador (ou VM).
// Vazio: escuta em todas as interfaces, como antes (rede da escola).
const HOST_PAINEL = process.env.PAINEL_HOST?.trim() || undefined;

server.listen(PORTA, HOST_PAINEL, () => {
  console.log(`\n============================================================`);
  console.log(`  PAINEL COSTA PRESENCA PRONTO E OPERACIONAL!`);
  console.log(`  Acesse no navegador: http://localhost:${PORTA}`);
  console.log(`============================================================\n`);
});
