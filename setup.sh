#!/usr/bin/env bash
# setup.sh — Instalación y verificación de dependencias de Magrobot
# Ejecutar desde la raíz del repositorio: bash setup.sh
set -euo pipefail

# ---------------------------------------------------------------------------
# Colores para mensajes de consola
# ---------------------------------------------------------------------------
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
NC='\033[0m' # sin color

ok()   { echo -e "${GREEN}[OK]${NC} $*"; }
warn() { echo -e "${YELLOW}[AVISO]${NC} $*"; }
fail() { echo -e "${RED}[ERROR]${NC} $*" >&2; exit 1; }
info() { echo -e "  $*"; }

echo ""
echo "============================================================"
echo "  Magrobot — Instalación de dependencias"
echo "============================================================"
echo ""

# ---------------------------------------------------------------------------
# 1. Verificar que estamos en macOS
# ---------------------------------------------------------------------------
if [[ "$(uname)" != "Darwin" ]]; then
  fail "Magrobot requiere macOS. Sistema detectado: $(uname)"
fi
ok "Sistema operativo: macOS"

# ---------------------------------------------------------------------------
# 2. Verificar que Homebrew esté instalado
# ---------------------------------------------------------------------------
if ! command -v brew &>/dev/null; then
  fail "Homebrew no está instalado. Instalarlo desde https://brew.sh y volver a ejecutar este script."
fi
ok "Homebrew disponible: $(brew --version | head -1)"

# ---------------------------------------------------------------------------
# 3. Verificar / instalar ffmpeg y verificar libopus
# ---------------------------------------------------------------------------
echo ""
echo "--- ffmpeg + libopus ---"
if ! command -v ffmpeg &>/dev/null; then
  warn "ffmpeg no encontrado. Instalando via Homebrew…"
  brew install ffmpeg
else
  ok "ffmpeg encontrado: $(ffmpeg -version 2>&1 | head -1)"
fi

if ffmpeg -codecs 2>/dev/null | grep -q libopus; then
  ok "libopus disponible en ffmpeg"
else
  fail "ffmpeg instalado pero libopus no está presente. Reinstala con: brew reinstall ffmpeg"
fi

# ---------------------------------------------------------------------------
# 4. Verificar / instalar whisper-cpp y resolver nombre del binario
# ---------------------------------------------------------------------------
echo ""
echo "--- whisper.cpp ---"
if ! command -v whisper-cli &>/dev/null && ! command -v whisper-cpp &>/dev/null && ! command -v main &>/dev/null; then
  warn "No se encontró ningún binario de whisper.cpp (whisper-cli/whisper-cpp/main). Instalando whisper-cpp via Homebrew…"
  brew install whisper-cpp
fi

# Resolver nombre del binario (whisper-cli es el nombre actual del formula)
WHISPER_BIN=""
if command -v whisper-cli &>/dev/null; then
  WHISPER_BIN="whisper-cli"
elif command -v whisper-cpp &>/dev/null; then
  WHISPER_BIN="whisper-cpp"
elif command -v main &>/dev/null; then
  WHISPER_BIN="main"
else
  fail "No se encontró el binario de whisper.cpp (whisper-cli / whisper-cpp / main). Instala con: brew install whisper-cpp"
fi
ok "Binario de whisper: $WHISPER_BIN ($(command -v "$WHISPER_BIN"))"

# ---------------------------------------------------------------------------
# 5. Descargar modelo ggml-small si no existe
# ---------------------------------------------------------------------------
echo ""
echo "--- Modelo ggml-small (multilingüe, incluye español) ---"

# Ruta preferida de Homebrew (Apple Silicon)
HOMEBREW_MODEL_DIR="/opt/homebrew/share/whisper-cpp/models"
HOMEBREW_MODEL_PATH="$HOMEBREW_MODEL_DIR/ggml-small.bin"

# Ruta alternativa Intel
INTEL_MODEL_DIR="/usr/local/share/whisper/models"
INTEL_MODEL_PATH="$INTEL_MODEL_DIR/ggml-small.bin"

WHISPER_MODEL_PATH=""

if [[ -f "$HOMEBREW_MODEL_PATH" ]]; then
  WHISPER_MODEL_PATH="$HOMEBREW_MODEL_PATH"
  ok "Modelo encontrado en: $WHISPER_MODEL_PATH"
elif [[ -f "$INTEL_MODEL_PATH" ]]; then
  WHISPER_MODEL_PATH="$INTEL_MODEL_PATH"
  ok "Modelo encontrado en: $WHISPER_MODEL_PATH"
else
  # Intentar usar el helper de Homebrew
  warn "Modelo ggml-small.bin no encontrado. Intentando descargarlo…"

  DOWNLOAD_SCRIPT="$(brew --prefix whisper-cpp 2>/dev/null)/share/whisper-cpp/download-ggml-model.sh"
  if [[ -f "$DOWNLOAD_SCRIPT" ]]; then
    info "Usando helper de Homebrew: $DOWNLOAD_SCRIPT"
    mkdir -p "$HOMEBREW_MODEL_DIR"
    bash "$DOWNLOAD_SCRIPT" small "$HOMEBREW_MODEL_DIR"
    if [[ -f "$HOMEBREW_MODEL_PATH" ]]; then
      WHISPER_MODEL_PATH="$HOMEBREW_MODEL_PATH"
      ok "Modelo descargado en: $WHISPER_MODEL_PATH"
    else
      warn "El helper no produjo el archivo en la ruta esperada."
    fi
  fi

  # Descarga manual si el helper no funcionó
  if [[ -z "$WHISPER_MODEL_PATH" ]]; then
    warn "Descargando ggml-small.bin desde Hugging Face…"
    mkdir -p "$HOMEBREW_MODEL_DIR"
    curl -L --progress-bar \
      "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.bin" \
      -o "$HOMEBREW_MODEL_PATH"
    if [[ -f "$HOMEBREW_MODEL_PATH" ]]; then
      WHISPER_MODEL_PATH="$HOMEBREW_MODEL_PATH"
      ok "Modelo descargado en: $WHISPER_MODEL_PATH"
    else
      fail "No se pudo descargar el modelo. Descárgalo manualmente desde:\n  https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.bin\ny configura WHISPER_MODEL en tu .env"
    fi
  fi
fi

echo ""
info "  → Configura WHISPER_MODEL en tu .env:"
info "    WHISPER_MODEL=$WHISPER_MODEL_PATH"

# ---------------------------------------------------------------------------
# 6. Verificar voz Paulina (macOS TTS)
# ---------------------------------------------------------------------------
echo ""
echo "--- Voz Paulina (macOS TTS) ---"
if say -v '?' 2>/dev/null | grep -qi "paulina"; then
  ok "Voz Paulina disponible"
else
  warn "La voz Paulina no está instalada en este sistema."
  info "Para instalarla:"
  info "  1. Abre Configuración del Sistema (System Settings)"
  info "  2. Ve a Accesibilidad → Contenido hablado (Accessibility → Spoken Content)"
  info "  3. Haz clic en el menú 'Voz del sistema' → Gestionar voces"
  info "  4. Busca 'Paulina' (Español, México) e instálala"
  info ""
  info "Después de instalar, vuelve a ejecutar este script para verificar."
  # No fallamos porque el usuario puede continuar la instalación después
fi

# ---------------------------------------------------------------------------
# 7. Verificar Claude CLI en PATH
# ---------------------------------------------------------------------------
echo ""
echo "--- Claude CLI ---"
if command -v claude &>/dev/null; then
  CLAUDE_VERSION=$(claude --version 2>/dev/null | head -1 || echo "(versión desconocida)")
  ok "claude en PATH: $CLAUDE_VERSION"
else
  warn "claude CLI no encontrado en PATH."
  info "Instálalo con:"
  info "  npm install -g @anthropic-ai/claude-code"
  info "O si usas pnpm:"
  info "  pnpm add -g @anthropic-ai/claude-code"
  info ""
  info "Después de instalar, vuelve a ejecutar este script para verificar."
fi

# ---------------------------------------------------------------------------
# 8. Verificar Node.js >= 22
# ---------------------------------------------------------------------------
echo ""
echo "--- Node.js ---"
if command -v node &>/dev/null; then
  NODE_VERSION=$(node --version)
  NODE_MAJOR=$(echo "$NODE_VERSION" | sed 's/v//' | cut -d. -f1)
  if [[ "$NODE_MAJOR" -ge 22 ]]; then
    ok "Node.js $NODE_VERSION (>= 22 requerido)"
  else
    fail "Node.js $NODE_VERSION encontrado, pero se requiere >= 22.\nInstala Node 22 o superior desde https://nodejs.org o con nvm:\n  nvm install 22 && nvm use 22"
  fi
else
  fail "Node.js no encontrado. Instala Node 22 o superior desde https://nodejs.org"
fi

# ---------------------------------------------------------------------------
# 9. Crear .env desde .env.example si no existe
# ---------------------------------------------------------------------------
echo ""
echo "--- Configuración ---"
if [[ ! -f ".env" ]]; then
  cp .env.example .env
  ok "Archivo .env creado desde .env.example"
  info ""
  info "  → IMPORTANTE: Edita .env y completa los valores requeridos:"
  info "    BOT_TOKEN=       (token de @BotFather)"
  info "    AUTHORIZED_CHAT_ID=  (tu chat ID numérico de @userinfobot)"
  info "    WHISPER_MODEL=$WHISPER_MODEL_PATH"
  info ""
else
  ok "Archivo .env ya existe (no se sobreescribe)"
fi

# ---------------------------------------------------------------------------
# 10. Crear repos.json desde repos.json.example si no existe
# ---------------------------------------------------------------------------
if [[ ! -f "repos.json" ]]; then
  cp repos.json.example repos.json
  ok "Archivo repos.json creado desde repos.json.example"
  info ""
  info "  → Edita repos.json con los alias y rutas absolutas de tus repositorios:"
  info "    [{ \"alias\": \"mi-repo\", \"path\": \"/Users/$(whoami)/dev/mi-repo\" }]"
  info ""
else
  ok "Archivo repos.json ya existe (no se sobreescribe)"
fi

# ---------------------------------------------------------------------------
# 11. Instalar dependencias de Node
# ---------------------------------------------------------------------------
echo ""
echo "--- Dependencias de Node ---"
if command -v pnpm &>/dev/null; then
  info "Instalando con pnpm…"
  pnpm install
elif command -v npm &>/dev/null; then
  info "Instalando con npm…"
  npm install
else
  fail "No se encontró pnpm ni npm. Instala Node.js desde https://nodejs.org"
fi
ok "Dependencias instaladas"

# ---------------------------------------------------------------------------
# 12. Próximos pasos
# ---------------------------------------------------------------------------
echo ""
echo "============================================================"
echo "  Instalación completada"
echo "============================================================"
echo ""
echo "Próximos pasos:"
echo ""
echo "  1. Edita .env y completa BOT_TOKEN, AUTHORIZED_CHAT_ID y WHISPER_MODEL"
echo "  2. Edita repos.json con los repos que quieres usar"
echo "  3. Iniciá el bot:"
echo "     npm start"
echo ""
echo "Para ejecutar como daemon launchd (inicio automático):"
echo "  Ver README.md → sección 'Ejecución como daemon launchd'"
echo ""
