# Magrobot

Agente de voz que dirige Claude Code desde Telegram: envías una nota de voz en español, el bot transcribe, ejecuta la tarea en el repositorio que elegiste y te responde con otra nota de voz contando qué pasó.

---

## Arquitectura

```
Telegram OGA
    │
    │  grammY (long polling) · auth guard (silencio total para otros chat_id)
    ▼
ffmpeg OGA → WAV 16 kHz mono
    │
    ▼
whisper-cli -l es --output-txt
    │   transcripción en español
    ▼
┌─────────────────────────────────────────────────────────────────────────────┐
│  Máquina de estados de pendientes                                           │
│                                                                             │
│  IDLE ──► GATE ──► RUNNING ──► CONFIRM ──► IDLE                            │
│            │                      │                                         │
│           (discard)             (abort)                                     │
│                                                                             │
│  IDLE ──► INPUT (relay de pregunta de Claude al dueño)                      │
│  IDLE ──► DIRTY_REPO (repo con cambios sin commit antes de ejecutar)        │
│  IDLE ──► RECOVERY (tareas pendientes detectadas al reiniciar)              │
└─────────────────────────────────────────────────────────────────────────────┘
    │  gate aprobado (sí, dale, procede, go, yes…)
    ▼
claude -p "<transcripción>"
       --output-format stream-json --verbose
       --resume <session_id>
       --disallowedTools "Bash(git push*),Bash(rm -rf*)…"
       --append-system-prompt "<instrucciones SDD + voice_summary>"
       cwd = ruta del repositorio activo
    │
    │  stream NDJSON · captura session_id · audit de herramientas
    │  detecta <needs_confirmation> y <needs_input> en el stream
    │
    ▼
parse: extractBlock(result, "voice_summary") || truncate(result, 240 chars)
    │
    ▼
say -v Paulina -o reply.aiff "<voice_summary>"
    │
    ▼
ffmpeg AIFF → OGG/Opus (libopus, 32k, 48 kHz, mono, -application voip)
    │
    ▼
Telegram: sendVoice(reply.ogg) + sendMessage(texto truncado con detalle)
```

---

## Prerrequisitos

- **macOS** (el bot usa `say -v Paulina` y depende de Homebrew)
- **Node.js >= 22** — verificar con `node --version`
- **Homebrew** — https://brew.sh
- **Claude CLI** (`claude`) en PATH — instalar con `npm install -g @anthropic-ai/claude-code`
- Cuenta de Telegram y un bot creado via **@BotFather**

---

## Instalación

### 1. Clonar el repositorio

```bash
git clone https://github.com/RodasRidar/magrobot.git
cd magrobot
```

### 2. Ejecutar el script de instalación

```bash
bash setup.sh
```

El script:
- Verifica macOS
- Instala `ffmpeg` y `whisper-cpp` via Homebrew si no están presentes
- Descarga el modelo `ggml-small.bin` (multilingüe, incluye español)
- Verifica la voz Paulina e imprime instrucciones si no está instalada
- Verifica `claude` en PATH
- Verifica Node >= 22
- Crea `.env` y `repos.json` desde los archivos de ejemplo si no existen
- Instala las dependencias de Node

### 3. Crear el bot de Telegram

1. Abre Telegram y busca **@BotFather**
2. Envía `/newbot` y sigue las instrucciones
3. BotFather te dará un token con formato `123456789:ABC-DEF...`
4. Copia ese token — lo vas a necesitar en `.env`

### 4. Obtener tu chat ID

1. Busca **@userinfobot** en Telegram
2. Envía cualquier mensaje
3. El bot responde con tu ID numérico (por ejemplo `987654321`)
4. Ese número va en `AUTHORIZED_CHAT_ID` en `.env`

### 5. Configurar .env

Edita `.env` con los valores obtenidos:

```env
BOT_TOKEN=123456789:ABC-DEFghijklmnop
AUTHORIZED_CHAT_ID=987654321
WHISPER_MODEL=/opt/homebrew/share/whisper-cpp/models/ggml-small.bin
```

Los demás valores tienen valores por defecto y son opcionales.

### 6. Configurar repos.json

Edita `repos.json` con los repositorios que quieres manejar desde el bot.
El formato es un **objeto** que mapea cada alias a su ruta absoluta:

```json
{
  "magronat": "/Users/richard/dev/magronat",
  "magroscrapper": "/Users/richard/dev/magroscrapper"
}
```

El alias (la clave) es el nombre corto que usas en los comandos (`/repo magronat`).
El valor debe ser la ruta absoluta al directorio raíz del repositorio en tu máquina.

---

## Ejecución

### Arranque de un solo comando (recomendado)

```bash
bash run.sh
```

`run.sh` verifica la configuración y las dependencias antes de arrancar: crea
`.env` y `repos.json` desde las plantillas si faltan, comprueba que `BOT_TOKEN`
y `AUTHORIZED_CHAT_ID` estén completos, valida que `ffmpeg`, whisper.cpp y
`claude` estén disponibles (si falta alguno, indica ejecutar `bash setup.sh`),
instala dependencias de Node si es necesario, y solo entonces inicia el bot.
Si algo falta, muestra exactamente qué completar y se detiene sin arrancar a medias.

### Modo desarrollo (una sola sesión de terminal)

```bash
npm start
```

Esto ejecuta `tsx src/index.ts` directamente. No hay un script `dev` separado.

### Ejecución como daemon launchd

Para que Magrobot inicie automáticamente con tu sesión de macOS:

**1. Copiar y editar la plantilla del plist:**

```bash
cp magrobot.plist.example ~/Library/LaunchAgents/com.magrobot.daemon.plist
```

Abre el archivo y reemplaza los dos placeholders:
- `INSTALL_PATH` → ruta absoluta al directorio de Magrobot (ej. `/Users/richard/dev/magrobot`)
- `USERNAME` → tu nombre de usuario de macOS (resultado de `whoami`)

**2. Cargar el agente:**

```bash
launchctl load ~/Library/LaunchAgents/com.magrobot.daemon.plist
```

**3. Verificar que esté corriendo:**

```bash
launchctl list | grep magrobot
```

**4. Ver logs en tiempo real:**

```bash
tail -f /ruta/a/magrobot/Magrobot.log
```

**5. Detener el daemon:**

```bash
launchctl unload ~/Library/LaunchAgents/com.magrobot.daemon.plist
```

> **Nota sobre variables de entorno:** launchd no carga `.env` automáticamente.
> Magrobot lee las variables de entorno via `process.env`. La forma más sencilla es
> exportarlas en el plist bajo `<key>EnvironmentVariables</key>`, o usar un wrapper
> script que cargue el `.env` antes de iniciar el proceso.

**Alternativa: pm2**

Si ya usas pm2:

```bash
pm2 start "npm start" --name magrobot --cwd /ruta/a/magrobot
pm2 save
pm2 startup
```

---

## Comandos y palabras clave de voz

El bot reconoce los siguientes comandos de texto y palabras clave al **inicio** de una nota de voz (normalizadas, sin acentos, minúsculas):

| Nota de voz (inicio de utterance) | Comando de texto | Acción |
|---|---|---|
| `cancel` | `/cancel` | Termina el proceso activo de Claude (SIGTERM al grupo de procesos); pasa a IDLE |
| `status` | `/status` | Reporta el tiempo de ejecución de la tarea activa y el repo |
| `discard` | `/discard` | Descarta el estado pendiente actual; pasa a IDLE |
| `go` | (botón inline) | Respuesta afirmativa en un estado pendiente activo |
| `yes` | (botón inline) | Respuesta afirmativa en un estado pendiente activo |
| `no` | (botón inline) | Respuesta negativa en un estado pendiente activo |
| `repos` | `/repos` | Lista los repositorios configurados |
| `switch <alias>` | `/repo <alias>` | Cambia el repo activo |
| `new session` | `/new` | Inicia una sesión fresca con nombre "default" en el repo activo |
| `new session <nombre>` | `/new <nombre>` | Inicia una sesión fresca con el nombre indicado |
| `switch session <nombre>` | `/session <nombre>` | Cambia a una sesión existente del repo activo |
| `sessions` | `/sessions` | Lista las sesiones nombradas del repo activo |
| `help` | `/help` | Muestra los comandos disponibles |
| `driving` | `/driving` | Activa el modo conducción (respuestas por voz) |
| `walking` | `/walking` | Desactiva el modo conducción |

### Palabras afirmativas reconocidas

En cualquier estado pendiente (gate, confirmación, pregunta, repo sucio, recovery):
`sí`, `si`, `dale`, `procede`, `go`, `yes`

### Flujo de confirmación de acciones críticas

Cuando Claude intenta ejecutar una acción bloqueada (por ejemplo `git push`), el bot:
1. Pausa la tarea
2. Envía una nota de voz: "¿Confirmas git push?"
3. Muestra botones inline [Ejecutar] / [Descartar]
4. Si confirmas, reanuda Claude con un allowlist estricto solo para esa acción
5. Audita cada herramienta invocada en el stream reanudado

---

## Modo conducción

- `/driving` — activa el modo conducción: los prompts de pendientes (gate, confirmación, preguntas de Claude) se reproducen por voz además de mostrarse como texto con botones. Las respuestas y errores son siempre voz + texto.
- `/walking` — desactiva el modo conducción (regresa al modo texto + botones).

El modo se persiste en disco y sobrevive reinicios.

---

## Troubleshooting

### `whisper-cli` no encontrado

El nombre del binario varía según la versión de Homebrew:

```bash
# Verificar cuál está disponible:
which whisper-cli || which whisper-cpp || which main

# Reinstalar si es necesario:
brew reinstall whisper-cpp
```

El preflight de Magrobot resuelve el binario disponible automáticamente al iniciar.

### Paulina no está instalada

La voz Paulina (español México) es parte del paquete de voces de accesibilidad de macOS.
Para instalarla:
1. Abre **Configuración del Sistema** → **Accesibilidad** → **Contenido hablado**
2. En "Voz del sistema" selecciona "Gestionar voces..."
3. Busca "Paulina" y descárgala

Verificar que esté disponible:
```bash
say -v '?' | grep -i paulina
```

### libopus no disponible en ffmpeg

```bash
# Verificar:
ffmpeg -codecs 2>/dev/null | grep libopus

# Si no aparece, reinstalar:
brew reinstall ffmpeg
```

### El bot no responde a mis mensajes

Verifica que `AUTHORIZED_CHAT_ID` en `.env` coincida exactamente con tu ID numérico de Telegram (obtenido con @userinfobot). El bot silencia cualquier otro chat sin responder ni loggear el contenido.

### Ver logs

```bash
tail -f Magrobot.log
```

---

## Fase 2 — Roadmap

Las siguientes funcionalidades están documentadas y fuera del alcance de la versión 1:

- **Llamadas de voz en tiempo real + "Hey Magrobot"** — integración userbot via MTProto/TDLib para activación por wake phrase sin tener que abrir Telegram manualmente.
- **Tareas en paralelo** — la versión 1 es estrictamente un proceso de Claude a la vez (FIFO). La versión 2 puede lanzar tareas en ramas aisladas simultáneamente.
- **Voces neurales en la nube** — la versión 1 usa `say -v Paulina` (local, gratuito). La versión 2 puede integrar ElevenLabs u otras APIs para voces de mayor calidad.
- Soporte multi-usuario, interfaz web, hosting remoto — Magrobot v1 corre exclusivamente en la Mac del dueño.
