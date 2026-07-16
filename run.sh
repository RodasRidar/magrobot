#!/usr/bin/env bash
# run.sh — Arranque de un solo comando para Magrobot.
# Verifica configuración y dependencias, guía qué falta y solo arranca
# cuando todo está listo. Uso: bash run.sh
set -euo pipefail

GREEN='\033[0;32m'; YELLOW='\033[1;33m'; RED='\033[0;31m'; NC='\033[0m'
ok()   { echo -e "${GREEN}[OK]${NC} $*"; }
warn() { echo -e "${YELLOW}[AVISO]${NC} $*"; }
fail() { echo -e "${RED}[ERROR]${NC} $*" >&2; exit 1; }

cd "$(dirname "$0")"

# --- 1. Archivos de configuración ------------------------------------------
if [[ ! -f .env ]]; then
  cp .env.example .env
  fail "Se creó .env desde la plantilla. Completa BOT_TOKEN y AUTHORIZED_CHAT_ID y vuelve a ejecutar."
fi
if [[ ! -f repos.json ]]; then
  cp repos.json.example repos.json
  fail "Se creó repos.json desde la plantilla. Define tus repos (formato { \"alias\": \"/ruta/absoluta\" }) y vuelve a ejecutar."
fi

# --- 2. Valores requeridos en .env -----------------------------------------
# shellcheck disable=SC1091
set -a; source .env; set +a
[[ -n "${BOT_TOKEN:-}" ]]         || fail "Falta BOT_TOKEN en .env (obtenlo de @BotFather)."
[[ -n "${AUTHORIZED_CHAT_ID:-}" ]] || fail "Falta AUTHORIZED_CHAT_ID en .env (obtenlo de @userinfobot)."

# --- 3. Dependencias del sistema -------------------------------------------
MISSING=0
command -v ffmpeg >/dev/null 2>&1 || { warn "ffmpeg no encontrado"; MISSING=1; }
{ command -v whisper-cli >/dev/null 2>&1 || command -v whisper-cpp >/dev/null 2>&1 || command -v main >/dev/null 2>&1; } \
  || { warn "binario de whisper.cpp no encontrado"; MISSING=1; }
command -v claude >/dev/null 2>&1 || { warn "claude CLI no encontrado en PATH"; MISSING=1; }
if [[ "$MISSING" -eq 1 ]]; then
  fail "Faltan dependencias del sistema. Ejecuta primero:  bash setup.sh"
fi

# --- 4. Dependencias de Node -----------------------------------------------
if [[ ! -d node_modules ]]; then
  warn "node_modules ausente. Instalando dependencias…"
  if command -v pnpm >/dev/null 2>&1; then pnpm install; else npm install; fi
fi

# --- 5. Arrancar ------------------------------------------------------------
ok "Configuración y dependencias verificadas. Iniciando Magrobot…"
if command -v pnpm >/dev/null 2>&1; then exec pnpm start; else exec npm start; fi
