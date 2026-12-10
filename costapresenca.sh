#!/usr/bin/env bash
# CostaPresenca - versao Linux (Ubuntu) do CostaPresenca.bat.
# Uso: ./costapresenca.sh [opcao]   (./costapresenca.sh --ajuda para ver as opcoes)
set -u

cd "$(dirname "$(readlink -f "$0")")" || exit 1
RAIZ="$(pwd)"
MODO="${1:-}"
ARG2="${2:-}"
LOGS="$RAIZ/data/logs"
UNIDADES="$HOME/.config/systemd/user"

info()  { echo "$*"; }
aviso() { echo "[AVISO] $*" >&2; }
erro()  { echo "[ERRO] $*" >&2; }

mostrar_ajuda() {
    cat <<'EOF'
Uso: ./costapresenca.sh [opcao]

Sem opcoes:
  Prepara o ambiente, coleta do Power BI (se configurado), consolida,
  gera a previa dos avisos e abre o Painel Web (http://localhost:3000).

Opcoes:
  --painel              So o Painel Web (e liga bot + ngrok, se configurados)
  --coleta              Coleta + consolidacao + previa, sem painel (e o que o cron roda)
  --login               Abre o navegador na tela para login institucional/MFA no Power BI
  --agendar [HH:MM]     Agenda a coleta diaria no crontab (padrao 17:30)
  --desagendar          Remove a coleta diaria do crontab
  --bot                 Liga so o bot de cadastro dos pais (porta 3001), em primeiro plano
  --diagnostico         Confere credenciais, numero e template da WhatsApp Cloud API
  --navegadores         Mostra quais navegadores a coleta consegue usar
  --instalar-servicos   Cria servicos systemd (painel, bot, ngrok) que sobem com a VM
  --remover-servicos    Para e remove esses servicos
  --status              Situacao dos servicos, do agendamento e da sessao do Power BI
  --ajuda               Mostra esta ajuda

Variaveis do .env usadas aqui: NAVEGADOR (auto|msedge|chrome|chromium) e
NAVEGADOR_DISPLAY (tela onde abrir o login, ex.: :10 numa sessao xrdp).
EOF
}

valor_env() {
    # Le uma variavel do .env sem executar o arquivo.
    [ -f .env ] || return 0
    grep -E "^[[:space:]]*$1[[:space:]]*=" .env | tail -n 1 | cut -d= -f2- | tr -d '\r' \
        | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' -e "s/^['\"]\\(.*\\)['\"]\$/\\1/"
}

verificar_node() {
    if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
        erro "Node.js/npm nao encontrados. Instale o Node.js 22 ou superior (veja INSTALACAO_UBUNTU.md)."
        exit 1
    fi
    local maior
    maior="$(node -p 'process.versions.node.split(".")[0]')"
    if [ "$maior" -lt 22 ]; then
        erro "Node.js $(node -v) e antigo demais; precisa do 22 ou superior."
        exit 1
    fi
}

preparar() {
    verificar_node
    mkdir -p "$LOGS"
    if [ ! -d node_modules ] || [ ! -d node_modules/qrcode ]; then
        info "[SETUP] Instalando dependencias (npm install)..."
        npm install || { erro "Falha no npm install."; exit 1; }
    fi
    if [ ! -f config/notificacoes.json ] && [ -f config/notificacoes.example.json ]; then
        info "[SETUP] Criando config/notificacoes.json a partir do modelo..."
        cp config/notificacoes.example.json config/notificacoes.json
    fi
    if [ ! -f config/local.json ] && [ -f config/reports.example.json ]; then
        info "[SETUP] Criando config/local.json a partir do modelo..."
        cp config/reports.example.json config/local.json
    fi
    if [ ! -f .env ] && [ -f .env.example ]; then
        info "[SETUP] Criando .env a partir do modelo..."
        cp .env.example .env
        chmod 600 .env
    fi
}

tem_tela() {
    # So a tela "de verdade" desta execucao. NAVEGADOR_DISPLAY fica para o login
    # pelo painel: a coleta agendada nao deve depender de uma sessao xrdp aberta.
    [ -n "${DISPLAY:-}" ] || [ -n "${WAYLAND_DISPLAY:-}" ]
}

com_tela() {
    # A coleta abre o navegador com janela. Sem tela (cron, SSH), usa uma tela virtual.
    if tem_tela; then
        "$@"
    elif command -v xvfb-run >/dev/null 2>&1; then
        xvfb-run -a --server-args="-screen 0 1920x1080x24" "$@"
    else
        erro "Sem tela para o navegador e xvfb-run nao instalado (sudo apt install xvfb)."
        return 1
    fi
}

servico_ativo() {
    command -v systemctl >/dev/null 2>&1 && systemctl --user is-active --quiet "$1" 2>/dev/null
}

porta_ocupada() {
    if command -v ss >/dev/null 2>&1; then
        ss -ltn 2>/dev/null | awk '{print $4}' | grep -qE "[:.]$1\$"
    else
        (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null
    fi
}

achar_ngrok() {
    if [ -x "$RAIZ/ngrok" ]; then echo "$RAIZ/ngrok"; else command -v ngrok 2>/dev/null; fi
}

esteira() {
    local rodar_powerbi=0
    if [ -f config/local.json ] && [ -d .auth/powerbi-profile ] \
        && ! grep -q "COLE-AQUI-A-URL-AUTORIZADA" config/local.json; then
        rodar_powerbi=1
    fi

    if [ "$rodar_powerbi" = 1 ]; then
        if grep -qE '"enabled": *true' config/local.json; then
            info "[1/5] Coleta de todos os relatorios habilitados do Power BI..."
            com_tela npm run collect:all || aviso "Falha na coleta de relatorios. Prosseguindo com os dados locais..."
        else
            info "[1/5] Nenhum relatorio generico habilitado em config/local.json. Pulando."
        fi
        echo
        if grep -q "aprendizagem-parana" config/local.json; then
            info "[2/5] Extracao analitica do Pre-Conselho..."
            com_tela npm run collect:pre-conselho || aviso "Falha na extracao do Pre-Conselho. Prosseguindo..."
        else
            info "[2/5] Relatorio Aprendizagem Parana nao configurado. Pulando o Pre-Conselho."
        fi
        echo
        info "[3/5] Extracao nominal de presenca e faltas..."
        if ! com_tela npm run collect:presente-alunos; then
            aviso "Falha na extracao de presenca nominal. Prosseguindo com os dados anteriores..."
            aviso "Se o Power BI pediu login, rode ./costapresenca.sh --login na tela da VM e tente de novo."
        fi
    else
        info "[1-3/5] Coleta do Power BI ignorada (config/local.json ou login institucional ainda nao configurados)."
        info "        Usando os CSV locais ja existentes em data/."
        info "        Para ativar: ./costapresenca.sh --login na tela da VM."
    fi

    echo
    info "[4/5] Gerando consolidacao executiva e Painel de Busca Ativa..."
    npm run consolidate || aviso "Falha na consolidacao dos dados. Prosseguindo..."
    echo
    info "[5/5] Gerando previa das notificacoes aos responsaveis (modo seguro, nao envia)..."
    npm run notificar || aviso "Nao foi possivel gerar a previa agora (ha CSV de presenca em data/presente-alunos?)."
}

ligar_bot() {
    # Liga bot e ngrok em segundo plano se configurados e ainda nao rodando
    # (como servico systemd ou por uma execucao anterior deste script).
    if [ -z "$(valor_env WHATSAPP_APP_SECRET)" ]; then
        info "[BOT] Bot do WhatsApp nao configurado (WHATSAPP_APP_SECRET vazio no .env). Pulando."
        return 0
    fi
    if servico_ativo costapresenca-bot || porta_ocupada 3001; then
        info "[BOT] O bot do WhatsApp ja esta ligado."
    else
        info "[BOT] Ligando o bot do WhatsApp em segundo plano (log: data/logs/bot.log)..."
        nohup npm run bot >>"$LOGS/bot.log" 2>&1 &
    fi
    local ngrok
    ngrok="$(achar_ngrok)"
    if [ -z "$ngrok" ]; then
        aviso "ngrok nao encontrado: sem ele as mensagens dos pais nao chegam ao bot."
        return 0
    fi
    if servico_ativo costapresenca-ngrok || pgrep -x ngrok >/dev/null 2>&1; then
        info "[BOT] O tunel ngrok ja esta ligado."
    else
        info "[BOT] Ligando o tunel ngrok em segundo plano (log: data/logs/ngrok.log)..."
        nohup "$ngrok" http 3001 --log stdout >>"$LOGS/ngrok.log" 2>&1 &
    fi
}

abrir_painel() {
    ligar_bot
    echo
    if servico_ativo costapresenca-painel; then
        info "O painel ja esta rodando como servico em http://localhost:${PORT:-3000}"
        if tem_tela && command -v xdg-open >/dev/null 2>&1; then xdg-open "http://localhost:${PORT:-3000}" >/dev/null 2>&1 & fi
        return 0
    fi
    info "============================================================"
    info "  INICIANDO PAINEL WEB DA SECRETARIA (http://localhost:${PORT:-3000})"
    info "============================================================"
    info "Deixe este terminal aberto enquanto usar o painel. Para parar: Ctrl+C."
    if tem_tela && command -v xdg-open >/dev/null 2>&1; then
        (sleep 3 && xdg-open "http://localhost:${PORT:-3000}" >/dev/null 2>&1) &
    fi
    npm start
}

login() {
    if ! tem_tela; then
        local tela
        tela="$(valor_env NAVEGADOR_DISPLAY)"
        if [ -z "$tela" ]; then
            erro "O login com MFA precisa de uma tela. Rode este comando na area de trabalho da VM"
            erro "(xrdp/VNC/console) ou por 'ssh -X'."
            exit 1
        fi
        export DISPLAY="$tela"
    fi
    info "[LOGIN] Abrindo o navegador para login institucional e MFA no Power BI..."
    info "        Quando o Power BI carregar, feche a janela do navegador."
    npm run login -- --config config/local.json
}

linha_cron() {
    local hh="${1%%:*}" mm="${1##*:}"
    printf '%d %d * * * cd %q && mkdir -p data/logs && PATH=%q /bin/bash %q --coleta >> data/logs/coleta-agendada.log 2>&1 # CostaPresenca_ColetaDiaria\n' \
        "$((10#$mm))" "$((10#$hh))" "$RAIZ" "$PATH" "$RAIZ/costapresenca.sh" | sed 's/%/\\%/g'
}

agendar() {
    local horario="${ARG2:-}"
    if [ -z "$horario" ]; then
        read -r -p "Horario da coleta diaria [17:30]: " horario || true
        horario="${horario:-17:30}"
    fi
    if ! [[ "$horario" =~ ^([01][0-9]|2[0-3]):[0-5][0-9]$ ]]; then
        erro "Horario invalido: use HH:MM (ex.: 17:30)."
        exit 1
    fi
    command -v crontab >/dev/null 2>&1 || { erro "cron nao instalado (sudo apt install cron)."; exit 1; }
    { crontab -l 2>/dev/null | grep -v "# CostaPresenca_ColetaDiaria"; linha_cron "$horario"; } | crontab - \
        || { erro "Nao foi possivel gravar o crontab."; exit 1; }
    info "[SUCESSO] Coleta diaria agendada para as $horario (log: data/logs/coleta-agendada.log)."
    info "          O horario segue o fuso da VM: $(cat /etc/timezone 2>/dev/null || date +%Z)."
}

desagendar() {
    if crontab -l 2>/dev/null | grep -q "# CostaPresenca_ColetaDiaria"; then
        crontab -l 2>/dev/null | grep -v "# CostaPresenca_ColetaDiaria" | crontab -
        info "Coleta diaria removida do crontab."
    else
        info "Nenhuma coleta diaria agendada."
    fi
}

navegadores() {
    info "Navegadores que a coleta consegue usar (NAVEGADOR=${NAVEGADOR:-$(valor_env NAVEGADOR)}):"
    local achou=0
    if [ -x /opt/microsoft/msedge/msedge ]; then info "  [x] msedge   (Microsoft Edge)"; achou=1; else info "  [ ] msedge   -> sudo npx playwright install msedge"; fi
    if [ -x /opt/google/chrome/chrome ]; then info "  [x] chrome   (Google Chrome)"; achou=1; else info "  [ ] chrome   -> sudo npx playwright install chrome"; fi
    if ls -d "${PLAYWRIGHT_BROWSERS_PATH:-$HOME/.cache/ms-playwright}"/chromium-* >/dev/null 2>&1; then
        info "  [x] chromium (do Playwright)"; achou=1
    else
        info "  [ ] chromium -> npx playwright install --with-deps chromium"
    fi
    [ -f .auth/navegador-usado.txt ] && info "Ultimo usado com sucesso: $(cat .auth/navegador-usado.txt)"
    [ "$achou" = 1 ] || aviso "Nenhum navegador encontrado: instale um dos acima."
}

escrever_unidade() {
    # $1 = nome, $2 = descricao, $3 = comando
    cat >"$UNIDADES/$1.service" <<EOF
[Unit]
Description=$2
After=network-online.target

[Service]
Type=simple
WorkingDirectory=$RAIZ
Environment=PATH=$PATH
ExecStart=$3
Restart=always
RestartSec=10
StandardOutput=append:$LOGS/$1.log
StandardError=append:$LOGS/$1.log

[Install]
WantedBy=default.target
EOF
}

instalar_servicos() {
    command -v systemctl >/dev/null 2>&1 || { erro "systemd nao disponivel."; exit 1; }
    mkdir -p "$UNIDADES" "$LOGS"
    local npm_bin
    npm_bin="$(command -v npm)"
    local ativar=(costapresenca-painel)
    escrever_unidade costapresenca-painel "CostaPresenca - Painel Web" "$npm_bin start"
    info "[OK] Servico costapresenca-painel (porta ${PORT:-3000})."
    if [ -n "$(valor_env WHATSAPP_APP_SECRET)" ]; then
        escrever_unidade costapresenca-bot "CostaPresenca - Bot de cadastro WhatsApp" "$npm_bin run bot"
        ativar+=(costapresenca-bot)
        info "[OK] Servico costapresenca-bot (porta 3001)."
        local ngrok
        ngrok="$(achar_ngrok)"
        if [ -n "$ngrok" ]; then
            escrever_unidade costapresenca-ngrok "CostaPresenca - Tunel ngrok do bot" "$ngrok http 3001 --log stdout"
            ativar+=(costapresenca-ngrok)
            info "[OK] Servico costapresenca-ngrok."
        else
            aviso "ngrok nao encontrado: servico do tunel nao criado."
        fi
    else
        info "[--] Bot nao configurado (WHATSAPP_APP_SECRET vazio): servicos do bot e do ngrok nao criados."
    fi
    systemctl --user daemon-reload
    systemctl --user enable --now "${ativar[@]}"
    # Sem "linger" os servicos do usuario so rodam enquanto ele estiver logado.
    if ! loginctl show-user "${USER:-$(id -un)}" -p Linger 2>/dev/null | grep -q yes; then
        if ! loginctl enable-linger "${USER:-$(id -un)}" 2>/dev/null; then
            aviso "Para os servicos subirem com a VM sem ninguem logado, rode: sudo loginctl enable-linger ${USER:-$(id -un)}"
        fi
    fi
    echo
    systemctl --user --no-pager status "${ativar[@]}" | grep -E "●|Active:" || true
    info "Logs em data/logs/. Depois de mudar o .env: systemctl --user restart ${ativar[*]}"
}

remover_servicos() {
    local s
    for s in costapresenca-painel costapresenca-bot costapresenca-ngrok; do
        if [ -f "$UNIDADES/$s.service" ]; then
            systemctl --user disable --now "$s" 2>/dev/null
            rm -f "$UNIDADES/$s.service"
            info "Removido: $s"
        fi
    done
    systemctl --user daemon-reload 2>/dev/null || true
}

status() {
    local s
    for s in costapresenca-painel costapresenca-bot costapresenca-ngrok; do
        if [ -f "$UNIDADES/$s.service" ]; then
            info "$s: $(systemctl --user is-active "$s" 2>/dev/null)"
        else
            info "$s: (servico nao instalado)"
        fi
    done
    local linha
    linha="$(crontab -l 2>/dev/null | grep "# CostaPresenca_ColetaDiaria")"
    if [ -n "$linha" ]; then
        info "Coleta diaria: agendada as $(echo "$linha" | awk '{printf "%02d:%02d", $2, $1}')"
    else
        info "Coleta diaria: nao agendada"
    fi
    if [ -d .auth/powerbi-profile ]; then info "Perfil do Power BI: existe (.auth/powerbi-profile)"; else info "Perfil do Power BI: ainda nao (rode --login)"; fi
    if [ -f "$LOGS/coleta-agendada.log" ]; then
        info "Ultimas linhas da coleta agendada:"
        tail -n 5 "$LOGS/coleta-agendada.log"
    fi
}

case "$MODO" in
    --ajuda|-h|--help) mostrar_ajuda; exit 0 ;;
    --agendar) agendar; exit 0 ;;
    --desagendar) desagendar; exit 0 ;;
    --status) status; exit 0 ;;
    --remover-servicos) remover_servicos; exit 0 ;;
esac

info "============================================================"
info "  COSTA PRESENCA - EXECUCAO UNIFICADA ($(date '+%d/%m/%Y %H:%M'))"
info "============================================================"
preparar

case "$MODO" in
    "") esteira; echo; abrir_painel ;;
    --coleta) esteira; echo; info "ESTEIRA CONCLUIDA!" ;;
    --painel) abrir_painel ;;
    --login) login ;;
    --bot) info "[BOT] Bot de cadastro na porta 3001 (o tunel precisa apontar para http://localhost:3001). Ctrl+C para parar."; npm run bot ;;
    --diagnostico) npm run whatsapp:diagnostico ;;
    --navegadores) navegadores ;;
    --instalar-servicos) instalar_servicos ;;
    *) erro "Opcao desconhecida: $MODO"; echo; mostrar_ajuda; exit 1 ;;
esac
