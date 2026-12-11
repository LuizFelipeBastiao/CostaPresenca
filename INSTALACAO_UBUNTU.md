# CostaPresença no Ubuntu (VM da UTFPR)

Passo a passo para colocar o sistema na VM Ubuntu, entrando por SSH. No Windows nada mudou: o `CostaPresenca.bat` continua igual. No Linux, o equivalente é o `costapresenca.sh`.

| Windows | Ubuntu |
|---|---|
| `CostaPresenca.bat` | `./costapresenca.sh` (mesmas opções, veja `./costapresenca.sh --ajuda`) |
| Microsoft Edge | Edge, Chrome ou Chromium: a coleta usa o que estiver instalado (`NAVEGADOR` no `.env`) |
| Agendador de Tarefas (`schtasks`) | `crontab` do usuário (o botão do painel usa ele sozinho) |
| Janelas minimizadas do bot e do ngrok | Serviços `systemd` que sobem junto com a VM |
| Edge com janela na sessão do Windows | Coleta agendada numa tela virtual (`xvfb-run`): não precisa de ninguém logado |

## 0. O que pedir para a TI

- Ubuntu 22.04 ou 24.04 **com área de trabalho** e um jeito de ver a tela: xrdp (Área de Trabalho Remota), VNC ou o console da VM. A tela só é usada para o **login com MFA no Power BI**; o resto é por SSH.
- SSH (porta 22) só pela rede ou VPN da UTFPR.
- 2 vCPU, 6 GB de RAM (8 GB é melhor) e 40 GB de disco persistente.
- Saída HTTPS (443) para a internet (lista de domínios no [REQUISITOS_VM.md](REQUISITOS_VM.md)).
- Para o link público do painel: veja a seção 7 (precisa de um nome DNS e das portas 80/443, ou de um túnel).

Se a VM vier sem área de trabalho, dá para instalar uma leve:

```bash
sudo apt update
sudo apt install -y xfce4 xfce4-goodies xrdp
echo xfce4-session > ~/.xsession
sudo systemctl enable --now xrdp
```

## 1. Programas

```bash
sudo timedatectl set-timezone America/Sao_Paulo    # as pastas de histórico e o cron usam a hora local
sudo apt update
sudo apt install -y git curl xvfb cron

# Node.js 22 (NodeSource)
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs
node -v    # precisa ser v22 ou mais novo
```

## 2. Projeto

```bash
cd ~
git clone https://github.com/LuizFelipeBastiao/CostaPresenca.git    # repositório privado: use um token ou chave de deploy
cd CostaPresenca
./costapresenca.sh --ajuda
```

Se `./costapresenca.sh` der "Permission denied", rode `chmod +x costapresenca.sh` (ou use `bash costapresenca.sh`).

Na primeira vez, `./costapresenca.sh --coleta` faz o `npm install` e cria `.env`, `config/local.json` e `config/notificacoes.json` a partir dos modelos. Sem login no Power BI ele só pula a coleta.

**Trazendo os dados do computador antigo** (rodando no computador antigo; troque `usuario@vm`):

```bash
scp .env config/local.json config/notificacoes.json usuario@vm:~/CostaPresenca/
scp -r data/cadastros data/painel usuario@vm:~/CostaPresenca/data/
```

Não copie a pasta `.auth/`: o login do Power BI precisa ser refeito na VM (passo 4).

## 3. Navegador

```bash
npx playwright install --with-deps chromium     # Chromium (o mais simples)
sudo npx playwright install msedge              # opcional: Microsoft Edge
./costapresenca.sh --navegadores                # mostra o que a coleta enxerga
```

Com `NAVEGADOR=auto` (o padrão), a coleta tenta primeiro o último navegador que funcionou, depois Edge, Chrome e Chromium, e usa o primeiro que abrir. Para fixar um: `NAVEGADOR=chromium` no `.env`. Trocar de navegador pode pedir login + MFA de novo, porque a sessão fica guardada no perfil.

## 4. `.env` e login no Power BI

```bash
nano .env
```

- `PAINEL_HOST=127.0.0.1` (o painel só fica visível dentro da VM; o acesso de fora passa pelo proxy ou túnel da seção 7).
- `PAINEL_USUARIO` e `PAINEL_SENHA` só se quiser outra conta inicial: sem eles, o painel nasce com **Admin / oficinapresenca**. Essa senha padrão é pública e só entra pelo próprio computador; o link público só aceita login depois de trocá-la em ⚙️ Configurações.
- Os segredos do WhatsApp, como no Windows.

Depois, **na área de trabalho da VM** (xrdp/VNC), abra um terminal e rode:

```bash
cd ~/CostaPresenca
./costapresenca.sh --login
```

Faça o login institucional e o MFA. Quando o Power BI carregar, feche a janela do navegador. Teste a coleta:

```bash
./costapresenca.sh --coleta
```

Pelo SSH também funciona: sem tela, o script abre o navegador numa tela virtual (`xvfb-run`).

## 5. Serviços (painel, bot e ngrok sempre ligados)

```bash
./costapresenca.sh --instalar-servicos
./costapresenca.sh --status
```

Isso cria serviços `systemd` do usuário: `costapresenca-painel` e, se o bot estiver configurado no `.env`, `costapresenca-bot` e `costapresenca-ngrok` (com o `ngrok` instalado ou na pasta do projeto). Eles voltam sozinhos se caírem ou se a VM reiniciar. Se o script avisar, rode uma vez `sudo loginctl enable-linger $USER`; sem isso os serviços só rodam com alguém logado.

- Logs: `data/logs/costapresenca-painel.log` (e `-bot`, `-ngrok`).
- Depois de mudar o `.env`: `systemctl --user restart costapresenca-painel costapresenca-bot`.
- Para tirar: `./costapresenca.sh --remover-servicos`.

**Botão "Entrar no Power BI" do painel:** como serviço, o painel não tem tela. Para o botão abrir o navegador na área de trabalho da VM, veja o número da tela num terminal dessa área de trabalho (`echo $DISPLAY`, ex.: `:10` no xrdp), coloque em `NAVEGADOR_DISPLAY=:10` no `.env` e reinicie o painel. O número pode mudar a cada sessão do xrdp; se não abrir, use `./costapresenca.sh --login` (passo 4).

## 6. Coleta diária

Pelo painel, aba **⚙️ Configurações → Coleta diária automática** (aberto dentro da VM), ou pelo terminal:

```bash
./costapresenca.sh --agendar 17:30
crontab -l                                   # confere
tail -f data/logs/coleta-agendada.log        # acompanha a execução
```

A coleta agendada roda numa tela virtual: não precisa de ninguém logado na área de trabalho.

## 7. Link para a escola

O painel mostra dados pessoais de alunos: na internet, só com **HTTPS** e o login do painel. Escolha com a TI:

**A. Caddy na própria VM (recomendada).** Precisa de um nome DNS apontando para a VM (ex.: `costapresenca.<campus>.utfpr.edu.br`) e das portas 80 e 443 abertas para a internet. O Caddy emite e renova o certificado sozinho.

```bash
sudo apt install -y caddy
sudo tee /etc/caddy/Caddyfile >/dev/null <<'EOF'
costapresenca.EXEMPLO.utfpr.edu.br {
    reverse_proxy 127.0.0.1:3000
}
EOF
sudo systemctl reload caddy
```

**B. Cloudflare Tunnel.** Não abre nenhuma porta de entrada; o endereço fica num domínio nosso na Cloudflare. Para um teste rápido, `cloudflared tunnel --url http://localhost:3000` gera um endereço `*.trycloudflare.com` temporário. Para uso real, crie um túnel com nome (veja a documentação do cloudflared).

Nos dois casos, o proxy não pode reescrever o cabeçalho `Host` (o Caddy e o cloudflared já não reescrevem).

**O que a escola faz pelo link:** tudo no painel (visão geral, prévia, disparo, telefones, bilhetes, ficha, histórico e troca da senha do painel). **O que só funciona dentro da VM:** a aba Configurações do sistema e os botões de login no Power BI e de agendamento, por segurança. Para usá-los do seu computador, abra um túnel SSH e acesse `http://localhost:3000`, que para o painel conta como a própria VM:

```bash
ssh -L 3000:127.0.0.1:3000 usuario@vm
```

## 8. Atualizar o sistema

```bash
cd ~/CostaPresenca
git pull
npm install
systemctl --user restart costapresenca-painel costapresenca-bot
```

## Problemas comuns

| Sintoma | O que fazer |
|---|---|
| `Nenhum navegador disponível` | `./costapresenca.sh --navegadores` e instale um (passo 3). |
| `Não há tela para abrir o navegador` | Rode pelo `./costapresenca.sh` (ele usa o `xvfb-run`) e confira se o `xvfb` está instalado. |
| A coleta cai no login da Microsoft | A sessão expirou: refaça o passo 4 na área de trabalho da VM. |
| `profile appears to be in use` | O navegador do login ainda está aberto: feche-o antes da coleta. |
| `$'\r': command not found` | O `.sh` ganhou quebras de linha do Windows: `sed -i 's/\r$//' costapresenca.sh` (o `.gitattributes` evita isso no `git clone`). |
| A coleta agendada não rodou | `grep CRON /var/log/syslog`, `crontab -l` e `data/logs/coleta-agendada.log`. Confira o fuso com `timedatectl`. |
