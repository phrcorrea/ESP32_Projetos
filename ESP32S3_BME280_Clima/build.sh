#!/usr/bin/env bash
# build.sh - compila o firmware da estacao de clima (ESP32-S3 N16R8)
# com arduino-cli e imprime versoes, caminho, tamanho e SHA-256 do .bin.
#
# Uso:
#   ./build.sh [pasta_do_sketch] [pasta_de_saida]
#
# Padroes:
#   pasta_do_sketch = <este diretorio>/ESP32S3_BME280_MQTT
#   pasta_de_saida  = <este diretorio>/build
#
# Versoes provadas da build v1.8.4 (o script imprime as instaladas
# e avisa se divergirem; divergencia nao bloqueia a compilacao):
#   arduino-cli 1.6.1 | core esp32:esp32 3.3.13 (nao 4.x)
#   Adafruit BME280 Library 2.3.0 | Adafruit Unified Sensor 1.2.0
#   Adafruit SSD1306 2.5.18       | Adafruit GFX Library 2.0.1
#   Adafruit BusIO 1.17.4         | PubSubClient 2.8
#
# Comportamento:
#   - Nunca altera a pasta do sketch: compila uma copia temporaria.
#   - Sem secrets.h na copia: injeta um secrets.h DUMMY (valores
#     ficticios obvios, marcados SECRETS_ARE_DUMMY) so na copia de
#     build, com aviso bem visivel. Binario generico, sem segredo:
#     pode ser hospedado publicamente para OTA, mas NAO serve para
#     provisionar placa nova esperando Wi-Fi/MQTT reais.
#   - Com secrets.h real (sem SECRETS_ARE_DUMMY): compila como esta,
#     sem imprimir nem copiar o conteudo, e avisa EM CAIXA ALTA que
#     o binario carrega as credenciais e nunca deve ser hospedado
#     publicamente.
#   - Nenhum segredo fica embutido neste script.
#   - Nao faz upload nem OTA: so compila e exporta os binarios.
#
# Variaveis de ambiente opcionais:
#   ARDUINO_CLI         caminho do binario arduino-cli
#                       (padrao: ~/workspace/tools/arduino-cli/arduino-cli
#                        se existir, senao arduino-cli do PATH)
#   ARDUINO_CLI_CONFIG  caminho do arduino-cli.yaml (opcional;
#                       se o arquivo nao existir, nao e passado)
#   FQBN                FQBN completo com opcoes da placa
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SKETCH_DIR="${1:-$SCRIPT_DIR/ESP32S3_BME280_MQTT}"
OUTPUT_DIR="${2:-$SCRIPT_DIR/build}"

if [ -z "${ARDUINO_CLI:-}" ]; then
  if [ -x "$HOME/workspace/tools/arduino-cli/arduino-cli" ]; then
    ARDUINO_CLI="$HOME/workspace/tools/arduino-cli/arduino-cli"
  else
    ARDUINO_CLI="arduino-cli"
  fi
fi
ARDUINO_CLI_CONFIG="${ARDUINO_CLI_CONFIG:-$HOME/workspace/tools/arduino-cli/arduino-cli.yaml}"
CLI_ARGS=()
if [ -f "$ARDUINO_CLI_CONFIG" ]; then
  CLI_ARGS=(--config-file "$ARDUINO_CLI_CONFIG")
fi

# ESP32S3 Dev Module, Flash 16MB, PSRAM OPI, USB CDC On Boot Enabled,
# Partition Scheme app3M_fat9M_16MB (2 slots OTA de 3MB cada).
FQBN="${FQBN:-esp32:esp32:esp32s3:USBMode=hwcdc,CDCOnBoot=cdc,FlashSize=16M,PSRAM=opi,PartitionScheme=app3M_fat9M_16MB}"

# Neste ambiente a rede sai por proxy; o arduino-cli ignora
# HTTPS_PROXY e so respeita ARDUINO_NETWORK_PROXY. O valor vem do
# ambiente em tempo de execucao e nunca e gravado em arquivo.
if [ -z "${ARDUINO_NETWORK_PROXY:-}" ] && [ -n "${https_proxy:-}" ]; then
  export ARDUINO_NETWORK_PROXY="$https_proxy"
fi

if ! command -v "$ARDUINO_CLI" >/dev/null 2>&1 && [ ! -x "$ARDUINO_CLI" ]; then
  echo "ERRO: arduino-cli nao encontrado/executavel em: $ARDUINO_CLI" >&2
  echo "Instale o arduino-cli ou aponte ARDUINO_CLI para o binario." >&2
  exit 1
fi
if [ ! -d "$SKETCH_DIR" ]; then
  echo "ERRO: pasta do sketch nao existe: $SKETCH_DIR" >&2
  exit 1
fi
SKETCH_NAME="$(basename "$SKETCH_DIR")"
if [ ! -f "$SKETCH_DIR/$SKETCH_NAME.ino" ]; then
  echo "ERRO: nao achei $SKETCH_NAME.ino dentro de $SKETCH_DIR" >&2
  echo "(o .ino principal precisa ter o mesmo nome da pasta)" >&2
  exit 1
fi

# Versoes instaladas x provadas (so leitura; nada e instalado).
echo "arduino-cli: $("$ARDUINO_CLI" version)"
echo "Core instalado (provado: esp32:esp32 3.3.13):"
"$ARDUINO_CLI" "${CLI_ARGS[@]}" core list 2>/dev/null | grep -E '^esp32:esp32[[:space:]]' || echo "  (core esp32 nao listado)"
echo "Bibliotecas instaladas (provadas entre parenteses):"
LIB_LIST="$("$ARDUINO_CLI" "${CLI_ARGS[@]}" lib list 2>/dev/null || true)"
for spec in "Adafruit BME280 Library|2.3.0" "Adafruit Unified Sensor|1.2.0" \
            "Adafruit SSD1306|2.5.18" "Adafruit GFX Library|2.0.1" \
            "Adafruit BusIO|1.17.4" "PubSubClient|2.8"; do
  name="${spec%%|*}"; proven="${spec##*|}"
  line="$(printf '%s\n' "$LIB_LIST" | grep -F "$name" | head -n 1 || true)"
  if [ -n "$line" ]; then
    echo "  $line  (provada: $proven)"
  else
    echo "  AVISO: biblioteca nao listada: $name (provada: $proven)"
  fi
done

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/clima-build.XXXXXX")"
trap 'rm -rf "$WORK_DIR"' EXIT
BUILD_SKETCH="$WORK_DIR/$SKETCH_NAME"
mkdir -p "$BUILD_SKETCH" "$OUTPUT_DIR"
# Copia sem artefatos de build anteriores.
(cd "$SKETCH_DIR" && tar --exclude='./build' -cf - .) | (cd "$BUILD_SKETCH" && tar -xf -)

SECRETS_REAL=0
if [ ! -f "$BUILD_SKETCH/secrets.h" ]; then
  echo "AVISO: sketch sem secrets.h -> injetando secrets.h DUMMY so na copia de build."
  echo "AVISO: binario generico, sem credenciais reais; nao provisiona placa nova."
  cat > "$BUILD_SKETCH/secrets.h" <<'EOF'
#pragma once
// DUMMY gerado pelo build.sh apenas para provar a compilacao.
// Valores ficticios obvios; nunca usar na placa.
#define SECRETS_ARE_DUMMY 1
#define WIFI_SSID "DUMMY_SSID_NAO_USAR"
#define WIFI_PASSWORD "DUMMY_PASSWORD_NAO_USAR"
#define MQTT_HOST "broker.mqtty.com"
#define MQTT_PORT 8883
#define MQTT_USERNAME "DUMMY_MQTT_USER_NAO_USAR"
#define MQTT_PASSWORD "DUMMY_MQTT_PASSWORD_NAO_USAR"
#define MQTT_TOPIC_PREFIX "esp32-clima"
EOF
elif grep -q 'SECRETS_ARE_DUMMY' "$BUILD_SKETCH/secrets.h"; then
  echo "AVISO: secrets.h presente, mas marcado SECRETS_ARE_DUMMY."
  echo "AVISO: binario generico, sem credenciais reais; nao provisiona placa nova."
else
  SECRETS_REAL=1
  echo "=================================================================="
  echo "ATENCAO: COMPILANDO COM secrets.h REAL."
  echo "O BINARIO GERADO CARREGA AS CREDENCIAIS (WI-FI E MQTT)."
  echo "NUNCA HOSPEDE ESSE .bin PUBLICAMENTE NEM O COMPARTILHE."
  echo "USE SO VIA USB OU HOSPEDAGEM PRIVADA, E APAGUE COPIAS EXTRAS."
  echo "=================================================================="
fi

echo "Sketch:      $SKETCH_DIR"
echo "FQBN:        $FQBN"
echo "Saida:       $OUTPUT_DIR"
echo "Compilando..."

"$ARDUINO_CLI" "${CLI_ARGS[@]}" compile \
  --fqbn "$FQBN" \
  --export-binaries \
  --output-dir "$OUTPUT_DIR" \
  "$BUILD_SKETCH"

BIN="$OUTPUT_DIR/$SKETCH_NAME.ino.bin"
if [ ! -f "$BIN" ]; then
  echo "ERRO: compilacao terminou mas nao achei o .bin esperado: $BIN" >&2
  ls -la "$OUTPUT_DIR" >&2
  exit 1
fi

SIZE="$(stat -c %s "$BIN")"
SHA256="$(sha256sum "$BIN" | awk '{print $1}')"
echo
echo "OK: build concluido"
echo "BIN:    $BIN"
echo "SIZE:   $SIZE bytes"
echo "SHA256: $SHA256"
if [ "$SECRETS_REAL" = "1" ]; then
  echo "=================================================================="
  echo "ATENCAO: ESTE .bin FOI COMPILADO COM secrets.h REAL E CARREGA"
  echo "AS CREDENCIAIS. NUNCA HOSPEDE PUBLICAMENTE NEM COMPARTILHE."
  echo "=================================================================="
fi
