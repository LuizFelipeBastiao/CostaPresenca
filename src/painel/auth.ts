/**
 * Login do painel web: uma conta (usuário + senha), sessões em memória e limite
 * de tentativas erradas. A senha nunca é gravada: o arquivo da conta guarda só
 * o sal e o hash scrypt. Na primeira vez, a conta nasce de PAINEL_USUARIO e
 * PAINEL_SENHA do .env; depois o próprio painel troca usuário e senha.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type http from "node:http";

export const COOKIE_SESSAO = "cp_sessao";
export const ARQUIVO_CONTA_PADRAO = "data/painel/conta.json";
export const SENHA_MINIMA = 8;
/**
 * Acesso padrão de toda instalação nova (também em .env.example). Como está no
 * GitHub, que é público, ele só entra pelo próprio computador: pelo link público
 * o login é recusado até alguém trocar a senha (ver `usaSenhaPadrao`).
 */
export const USUARIO_PADRAO = "Admin";
export const SENHA_PADRAO = "oficinapresenca";
const SENHA_MAXIMA = 200;
const SCRYPT = { N: 16384, r: 8, p: 1 } as const;
const TAMANHO_HASH = 64;

export class ErroConta extends Error {}

interface ContaArmazenada {
  usuario: string;
  sal: string;
  hash: string;
  atualizadoEm: string;
}

function hashSenha(senha: string, sal: Buffer): Buffer {
  return crypto.scryptSync(senha.normalize("NFC"), sal, TAMANHO_HASH, SCRYPT);
}

function criarRegistro(usuario: string, senha: string): ContaArmazenada {
  const sal = crypto.randomBytes(16);
  return {
    usuario,
    sal: sal.toString("hex"),
    hash: hashSenha(senha, sal).toString("hex"),
    atualizadoEm: new Date().toISOString()
  };
}

export function validarUsuario(usuario: unknown): string {
  const u = typeof usuario === "string" ? usuario.trim() : "";
  if (u.length < 3 || u.length > 40 || /[\s\p{C}]/u.test(u)) {
    throw new ErroConta("O usuário precisa ter de 3 a 40 caracteres, sem espaços.");
  }
  return u;
}

export function validarSenhaNova(senha: unknown, aceitarPadrao = false): string {
  const s = typeof senha === "string" ? senha : "";
  if (s.length < SENHA_MINIMA) throw new ErroConta(`A senha precisa ter pelo menos ${SENHA_MINIMA} caracteres.`);
  if (s.length > SENHA_MAXIMA) throw new ErroConta("Senha longa demais.");
  if (!aceitarPadrao && s === SENHA_PADRAO) throw new ErroConta("Escolha uma senha diferente da senha padrão.");
  return s;
}

/** A conta única do painel, guardada em `data/painel/conta.json`. */
export class ContaPainel {
  private constructor(
    private readonly arquivo: string,
    private registro: ContaArmazenada | null
  ) {}

  /**
   * Lê a conta do arquivo. Se ele ainda não existe e `inicial` foi dado (vindo
   * do .env), cria a conta com esses dados e grava o arquivo.
   */
  static carregar(arquivo: string, inicial?: { usuario?: string | undefined; senha?: string | undefined }): ContaPainel {
    const caminho = path.resolve(arquivo);
    if (fs.existsSync(caminho)) {
      const bruto = JSON.parse(fs.readFileSync(caminho, "utf8")) as Partial<ContaArmazenada>;
      if (typeof bruto.usuario !== "string" || typeof bruto.sal !== "string" || typeof bruto.hash !== "string") {
        throw new Error(`Arquivo da conta do painel inválido: ${caminho}`);
      }
      return new ContaPainel(caminho, bruto as ContaArmazenada);
    }
    const conta = new ContaPainel(caminho, null);
    if (inicial?.usuario?.trim() && inicial.senha) {
      conta.gravar(criarRegistro(validarUsuario(inicial.usuario), validarSenhaNova(inicial.senha, true)));
    }
    return conta;
  }

  get configurada(): boolean {
    return this.registro !== null;
  }

  get usuario(): string | null {
    return this.registro?.usuario ?? null;
  }

  get atualizadoEm(): string | null {
    return this.registro?.atualizadoEm ?? null;
  }

  /** Confere usuário (sem diferenciar maiúsculas) e senha em tempo constante. */
  autenticar(usuario: unknown, senha: unknown): boolean {
    const u = typeof usuario === "string" ? usuario.trim() : "";
    const s = typeof senha === "string" ? senha : "";
    // Sem conta, ou com usuário errado, o scrypt roda mesmo assim, para o tempo
    // de resposta não revelar se o usuário existe.
    const sal = this.registro ? Buffer.from(this.registro.sal, "hex") : crypto.randomBytes(16);
    const calculado = hashSenha(s.slice(0, SENHA_MAXIMA), sal);
    if (!this.registro) return false;
    const esperado = Buffer.from(this.registro.hash, "hex");
    const senhaOk = esperado.length === calculado.length && crypto.timingSafeEqual(esperado, calculado);
    const usuarioOk = u.toLocaleLowerCase("pt-BR") === this.registro.usuario.toLocaleLowerCase("pt-BR");
    return senhaOk && usuarioOk;
  }

  /** Troca usuário e senha. Exige a senha atual. */
  alterar(senhaAtual: unknown, novoUsuario: unknown, novaSenha: unknown): void {
    if (!this.registro) throw new ErroConta("A conta do painel ainda não foi criada.");
    if (!this.autenticar(this.registro.usuario, senhaAtual)) throw new ErroConta("A senha atual está incorreta.");
    const usuario = validarUsuario(novoUsuario);
    const senha = typeof novaSenha === "string" && novaSenha !== "" ? validarSenhaNova(novaSenha) : null;
    if (senha === null) {
      this.gravar({ ...this.registro, usuario, atualizadoEm: new Date().toISOString() });
    } else {
      this.gravar(criarRegistro(usuario, senha));
    }
  }

  private senhaPadraoCache: boolean | null = null;

  /** A conta ainda usa a senha padrão (pública)? */
  get usaSenhaPadrao(): boolean {
    if (!this.registro) return false;
    if (this.senhaPadraoCache === null) {
      const calculado = hashSenha(SENHA_PADRAO, Buffer.from(this.registro.sal, "hex"));
      const esperado = Buffer.from(this.registro.hash, "hex");
      this.senhaPadraoCache = esperado.length === calculado.length && crypto.timingSafeEqual(esperado, calculado);
    }
    return this.senhaPadraoCache;
  }

  private gravar(registro: ContaArmazenada): void {
    fs.mkdirSync(path.dirname(this.arquivo), { recursive: true });
    const tmp = `${this.arquivo}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(registro, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, this.arquivo);
    this.registro = registro;
    this.senhaPadraoCache = null;
  }
}

interface Sessao {
  usuario: string;
  criadaEm: number;
  ultimoUso: number;
}

/** Sessões em memória: reiniciar o painel desconecta todo mundo. */
export class Sessoes {
  private readonly mapa = new Map<string, Sessao>();

  constructor(
    readonly inatividadeMs = 8 * 60 * 60 * 1000,
    readonly duracaoMaximaMs = 24 * 60 * 60 * 1000,
    private readonly agora: () => number = Date.now
  ) {}

  criar(usuario: string): string {
    const token = crypto.randomBytes(32).toString("base64url");
    const t = this.agora();
    this.mapa.set(token, { usuario, criadaEm: t, ultimoUso: t });
    return token;
  }

  /** Devolve o usuário da sessão e renova o prazo de inatividade, ou null. */
  validar(token: string | undefined): string | null {
    if (!token) return null;
    const s = this.mapa.get(token);
    if (!s) return null;
    const t = this.agora();
    if (t - s.ultimoUso > this.inatividadeMs || t - s.criadaEm > this.duracaoMaximaMs) {
      this.mapa.delete(token);
      return null;
    }
    s.ultimoUso = t;
    return s.usuario;
  }

  encerrar(token: string | undefined): void {
    if (token) this.mapa.delete(token);
  }

  /** Encerra todas as sessões, menos `manter` (usado ao trocar a senha). */
  encerrarOutras(manter: string | undefined, novoUsuario: string): void {
    for (const token of [...this.mapa.keys()]) {
      if (token !== manter) this.mapa.delete(token);
    }
    const atual = manter ? this.mapa.get(manter) : undefined;
    if (atual) atual.usuario = novoUsuario;
  }
}

/** Bloqueia por um tempo quem erra a senha várias vezes seguidas. */
export class LimiteTentativas {
  private readonly falhas = new Map<string, { quantidade: number; inicio: number; bloqueadoAte: number }>();

  constructor(
    readonly maxFalhas = 5,
    readonly janelaMs = 15 * 60 * 1000,
    readonly bloqueioMs = 15 * 60 * 1000,
    private readonly agora: () => number = Date.now
  ) {}

  /** Segundos que faltam para liberar a chave, ou 0. */
  bloqueado(chave: string): number {
    const f = this.falhas.get(chave);
    if (!f) return 0;
    const resta = f.bloqueadoAte - this.agora();
    return resta > 0 ? Math.ceil(resta / 1000) : 0;
  }

  registrarFalha(chave: string): void {
    const t = this.agora();
    let f = this.falhas.get(chave);
    if (!f || t - f.inicio > this.janelaMs) {
      f = { quantidade: 0, inicio: t, bloqueadoAte: 0 };
      this.falhas.set(chave, f);
    }
    f.quantidade++;
    if (f.quantidade >= this.maxFalhas) {
      f.bloqueadoAte = t + this.bloqueioMs;
      f.quantidade = 0;
      f.inicio = t;
    }
    if (this.falhas.size > 10_000) this.falhas.clear();
  }

  limpar(chave: string): void {
    this.falhas.delete(chave);
  }
}

export function lerCookies(req: http.IncomingMessage): Map<string, string> {
  const cookies = new Map<string, string>();
  for (const parte of String(req.headers.cookie ?? "").split(";")) {
    const i = parte.indexOf("=");
    if (i <= 0) continue;
    const nome = parte.slice(0, i).trim();
    const valor = parte.slice(i + 1).trim();
    try {
      cookies.set(nome, decodeURIComponent(valor));
    } catch {}
  }
  return cookies;
}

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

export function conexaoLocal(req: http.IncomingMessage): boolean {
  return LOOPBACK.has(req.socket.remoteAddress ?? "");
}

const CABECALHOS_DE_PROXY = ["x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "forwarded", "x-real-ip"];

/**
 * O pedido veio de fora deste computador? O proxy reverso e o túnel rodam na
 * própria máquina e chegam por loopback, mas trazem algum cabeçalho de proxy.
 */
export function pedidoDeFora(req: http.IncomingMessage): boolean {
  return !conexaoLocal(req) || CABECALHOS_DE_PROXY.some((h) => req.headers[h] !== undefined);
}

/**
 * Endereço de quem está do outro lado. Atrás do proxy reverso ou do túnel (que
 * rodam na própria VM e por isso chegam por loopback), vale o último endereço
 * de X-Forwarded-For, que é o que o proxy acrescentou.
 */
export function ipCliente(req: http.IncomingMessage): string {
  const remoto = req.socket.remoteAddress ?? "";
  const xff = req.headers["x-forwarded-for"];
  if (LOOPBACK.has(remoto) && typeof xff === "string" && xff.trim()) {
    return xff.split(",").pop()!.trim();
  }
  return remoto;
}

/** O pedido chegou por HTTPS (através do proxy reverso ou do túnel na própria VM)? */
export function viaHttps(req: http.IncomingMessage): boolean {
  return conexaoLocal(req) && String(req.headers["x-forwarded-proto"] ?? "").split(",")[0]?.trim() === "https";
}

export function cookieSessao(req: http.IncomingMessage, token: string, maxAgeSegundos: number): string {
  const partes = [
    `${COOKIE_SESSAO}=${token}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    `Max-Age=${maxAgeSegundos}`
  ];
  if (viaHttps(req)) partes.push("Secure");
  return partes.join("; ");
}
