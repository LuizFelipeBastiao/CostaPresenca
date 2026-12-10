# CostaPresença na VM da UTFPR: o que precisamos

Documento para o professor e para a equipe de TI que vai criar a máquina virtual.

## Em uma frase

Uma VM **Windows Server** ligada 24 horas, com **8 GB de RAM**, **4 vCPUs** e **50 GB de disco**, acesso por **Área de Trabalho Remota (RDP)** só pela rede ou VPN da UTFPR, e **saída HTTPS (443) para a internet**. Como a secretaria da escola vai abrir o painel de fora da UTFPR, precisamos também de **um endereço HTTPS público** para o painel (ver seção 2).

## O que o sistema faz na VM

| Parte | O que é | Quando roda | Porta |
|---|---|---|---|
| Coleta | Abre o Microsoft Edge (janela visível) e lê os relatórios do Power BI da SEED-PR | 1 vez por dia (tarefa agendada) | nenhuma (só saída) |
| Consolidação e prévia dos avisos | Scripts Node.js que leem e gravam arquivos em `data/` | logo depois da coleta | nenhuma |
| Painel web da secretaria | Servidor Node.js | sempre ligado | **3000/TCP**, só dentro da VM |
| Bot de cadastro dos pais (WhatsApp) | Servidor Node.js que recebe o webhook da Meta | sempre ligado | **3001/TCP**, só dentro da VM |
| Túnel ngrok | Publica só o `/webhook` do bot em HTTPS para a Meta | sempre ligado | nenhuma (conexão de saída) |

## 1. Máquina virtual

| Item | Mínimo | Recomendado | Por quê |
|---|---|---|---|
| Sistema operacional | Windows 10/11 Pro ou Windows Server 2022 com interface gráfica | Windows Server 2022/2025 com "Desktop Experience" | O projeto foi feito para Windows (`.bat`, Agendador de Tarefas, Edge). Nesse caso não precisa mudar o código. |
| vCPU | 2 | 4 | O Power BI no Edge é pesado; com 2 vCPUs a coleta fica lenta. |
| RAM | 6 GB | 8 GB | Windows ~3 GB, Edge com Power BI 1,5 a 2 GB, processos Node (painel, bot, coleta) ~0,5 GB, mais folga. |
| Disco | 40 GB (Windows Server) | 50 GB | Quase tudo é o próprio Windows (~25 GB instalado, crescendo com as atualizações). O projeto usa menos de 2 GB: dependências ~70 MB, perfil do Edge ~0,7 GB, CSVs de histórico com alguns MB por mês. Windows 10/11 exige 64 GB no instalador; Linux precisaria de 20 GB. |
| Disco persistente | obrigatório | | A VM não pode voltar a um snapshot a cada reinício: a sessão do Power BI e os cadastros dos pais ficam no disco. |
| Ligada 24 h | obrigatório | | O bot precisa estar no ar para receber as mensagens dos pais. Desligar suspensão e hibernação. |
| Fuso horário | America/Sao_Paulo | | As pastas de histórico usam a data local. |

## 2. Rede

### Entrada (de fora para a VM)

| Porta | Protocolo | De onde | Para quê |
|---|---|---|---|
| 3389 | TCP (RDP) | **Somente** rede interna ou VPN da UTFPR | Administração e o login no Power BI com MFA (feito por uma pessoa, na tela da VM) |

**Não abrir** as portas 3000 (painel) e 3001 (bot) diretamente. Os dois escutam só em `127.0.0.1` dentro da VM (`PAINEL_HOST=127.0.0.1` no `.env`). O bot fala com a internet pelo túnel ngrok, por conexão de saída.

**Painel para a secretaria da escola (fora da UTFPR).** O painel mostra dados pessoais de alunos, então só vai para a internet com **HTTPS e login**. O login já está pronto no painel (usuário e senha, bloqueio depois de 5 tentativas erradas, troca de senha na aba Configurações); falta o HTTPS. Para o HTTPS, uma destas opções, a escolher com a TI:

| Opção | O que a TI precisa liberar |
|---|---|
| A. Proxy reverso na própria VM (recomendada) | Um nome DNS da UTFPR (ex.: `costapresenca.<campus>.utfpr.edu.br`), **entrada 443/TCP** da internet para a VM e um certificado (pode ser Let's Encrypt, que também precisa da **porta 80/TCP** para emitir e renovar). O proxy (Caddy ou IIS) recebe na 443 e repassa para `127.0.0.1:3000`. |
| B. Túnel (Cloudflare Tunnel ou ngrok) | Nenhuma porta de entrada; só saída 443. O endereço fica num domínio externo (ngrok, ou um domínio nosso na Cloudflare), e a política de TI da UTFPR precisa permitir isso. |

### Saída (da VM para a internet), HTTPS 443

| Destino | Para quê |
|---|---|
| `app.powerbi.com`, `*.powerbi.com`, `*.analysis.windows.net`, `*.pbidedicated.windows.net` | Relatórios do Power BI da SEED-PR |
| `login.microsoftonline.com` e demais endereços de login da Microsoft (`*.msauth.net`, `*.msftauth.net`, `*.live.com`) | Login institucional com MFA |
| `graph.facebook.com` | Envio de mensagens pela WhatsApp Cloud API |
| Domínios do ngrok (`*.ngrok.com`, `*.ngrok-free.app`, `*.ngrok.io`) | Túnel do bot |
| `registry.npmjs.org`, `nodejs.org`, `github.com` | Instalação e atualização do projeto |
| SMTP 587 (só se usarmos e-mail) | Avisos por e-mail |

Se a rede da UTFPR obrigar o uso de **proxy** para sair para a internet, precisamos saber antes: o npm e o Edge usam o proxy do Windows, mas o envio pelo WhatsApp é feito pelo `fetch` do Node e vai precisar de ajuste.

## 3. Software a instalar na VM

- Node.js 22 LTS ou mais novo (https://nodejs.org)
- Git
- Microsoft Edge (já vem no Windows 10/11 e no Server 2022)
- ngrok, com uma conta gratuita e o authtoken configurado (`ngrok config add-authtoken ...`)
- Uma conta de usuário do Windows para o sistema, com permissão para criar tarefas agendadas

Depois é só copiar o projeto, criar `config/local.json`, `config/notificacoes.json` e `.env` (o `CostaPresenca.bat` cria a partir dos modelos) e, no painel (aba ⚙️ Configurações, dentro da própria VM), clicar em **🔑 Entrar no Power BI** e **⏰ Agendar coleta diária**.

## 4. Pontos para combinar antes

1. **Endereço público do painel.** A secretaria vai abrir o painel da escola, fora da rede da UTFPR. Precisamos que a TI escolha entre as opções A e B da seção 2. Enquanto o HTTPS não estiver pronto, o painel continua fechado dentro da VM: sem HTTPS a senha passaria aberta pela internet.
2. **Login no Power BI.** A coleta usa a conta institucional de um servidor da escola, com MFA. Essa pessoa vai precisar entrar na VM por acesso remoto para fazer o login, e de novo sempre que a sessão expirar. Precisamos testar cedo se a SEED não bloqueia logins vindos da rede da UTFPR (política de acesso condicional).
3. **Sessão do Windows aberta.** A coleta abre o Edge com janela, então precisa de um usuário logado. Ao sair da RDP, é preciso **desconectar** (fechar a janela), não "Sair". Se a VM reiniciar, alguém tem que entrar de novo, a não ser que a TI permita logon automático desse usuário.
4. **Dados pessoais (LGPD).** A VM vai guardar nomes, CGM e frequência de alunos e telefones de responsáveis. Precisamos da autorização da escola para isso, acesso à VM restrito à equipe, e combinar se haverá backup e onde (pastas `data/`, `.auth/`, `config/` e o arquivo `.env`).

## 5. VM Linux (Ubuntu)

A VM será Ubuntu, e o projeto já está pronto para isso: o passo a passo está no [INSTALACAO_UBUNTU.md](INSTALACAO_UBUNTU.md). O que muda em relação ao Windows descrito acima:

- Ubuntu 22.04/24.04 com ambiente gráfico leve e acesso à tela (xrdp, VNC ou console), só para o login com MFA. O resto é feito por SSH. 2 vCPU, 6 GB de RAM (8 GB é melhor), 40 GB de disco.
- Porta de entrada: 22 (SSH) no lugar da 3389, também só pela rede ou VPN da UTFPR.
- Navegador: Edge para Linux, Chrome ou o Chromium do Playwright. A coleta usa o que estiver instalado.
- `costapresenca.sh` no lugar do `.bat`; serviços `systemd` para o painel, o bot e o ngrok; coleta diária pelo `crontab`, rodando numa tela virtual (`xvfb-run`). Assim a coleta não depende de ninguém logado na área de trabalho, e o item 3 da seção 4 deixa de valer.
- HTTPS do painel: Caddy no lugar do IIS na opção A.

## Ajustes já feitos no projeto para a VM

- Login no painel: usuário e senha (guardada só como hash em `data/painel/conta.json`), sessão de até 24 horas, bloqueio de 15 minutos depois de 5 tentativas erradas e troca de usuário e senha na aba Configurações. A conta inicial vem de `PAINEL_USUARIO` e `PAINEL_SENHA` no `.env`. Atrás do proxy reverso, o cookie da sessão sai marcado como `Secure`, e a aba de configurações do sistema continua aceitando só quem está na própria VM. O proxy ou o túnel não podem reescrever o cabeçalho `Host`.

- `PAINEL_HOST` no `.env`: com `127.0.0.1` o painel fica acessível só dentro da VM. Vazio mantém o comportamento antigo (rede da escola).
- O painel deixou de responder com `Access-Control-Allow-Origin: *` e recusa POST vindo de outro site. Antes, qualquer página aberta no navegador podia ler os dados dos alunos e disparar avisos pelo painel.
