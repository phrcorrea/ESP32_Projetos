/*
  ESP32-S3 + BME280 + OLED SSD1306 + MPU-6050 + MQTT/TLS - v1.8.4

  Estacao de clima: le temperatura, umidade e pressao barometrica
  do BME280 por I2C e publica o estado retido via MQTT/TLS para
  o Painel do Clima ler remotamente.

  Topicos:
    esp32-clima/state         JSON retido (leitura + saude da placa)
    esp32-clima/availability  online/offline retido (Last Will)
    esp32-clima/cmd           comandos, nunca retidos:
                              status | interval=5..3600 | display=on | display=off
                              light=cal_dark | light=cal_light | light=cal_reset
                              night=auto | night=on | night=off
                              motion=calibrate
                              ota=<url-https>|<sha256-hex-64>

  OTA: baixa o .bin por HTTPS e grava na particao inativa, mas
  so finaliza e reinicia se o SHA-256 calculado durante o
  download conferir com o hash do comando. O hash chega pelo
  canal MQTT/TLS autenticado; e ele que garante a integridade,
  por isso o download usa setInsecure() sem abrir mao da
  verificacao. Sem hash valido, nao ha atualizacao.
  Freios: prazo total de 5 min, cooldown de 10 min entre
  tentativas, URL de rede local recusada, heap minimo checado
  e segundo comando durante o download rejeitado.
  Download sem Content-Length (chunked, desde a v1.4.1):
  aceito, com limite duro pelo tamanho da particao OTA e o
  mesmo prazo e hash; o progresso sai em KB baixados, sem %
  inventado.
  Segredos na NVS (v1.4.0): na primeira boot com secrets.h
  real, as credenciais (Wi-Fi e MQTT) sao gravadas na NVS
  (namespace "clima") e passam a valer de la. Binario generico
  (sem secrets.h ou com dummy marcado SECRETS_ARE_DUMMY) nunca
  apaga nem sobrescreve segredo bom: placeholder nao grava na
  NVS. Assim o OTA automatico usa .bin sem segredo nenhum.
  ATENCAO: a PRIMEIRA instalacao da v1.4.0 precisa ser um build
  com secrets.h real (USB ou OTA compilado pelo dono); instalar
  direto o generico sobre a v1.3.2 deixa a placa sem
  credenciais ate regravar via USB. O estado publica
  "secrets_source" (nvs|secrets_h|none), sem vazar valor.
  Reset de credenciais: segurar o botao BOOT por 10 s com a
  placa ligada limpa a NVS e reinicia (acesso fisico); depois
  regravar via USB com o secrets.h novo. Nao ha comando MQTT
  de reset de proposito (ver README).
  Risco residual, sem maquiagem: quem tiver a credencial MQTT
  pode comandar um OTA com o binario que quiser (o hash prova
  integridade, nao autoria; assinatura fica para o futuro) e
  um build com secrets.h real continua carregando os segredos
  compilados. Detalhes no README.
  Exige esquema de particoes com slots OTA (a primeira gravacao
  com OTA e via USB).

  Iluminacao ambiente (v1.5.0): LDR em divisor de tensao
  (3V3 -> LDR -> GPIO4/ADC1 -> resistor de 10k -> GND; mais
  luz = tensao maior no pino). Publica "light_raw" (0..4095),
  "light_pct" e "light_calibrated". Calibracao de dois pontos
  (escuro total = 0%, luz total = 100%) pelos comandos
  light=cal_dark / light=cal_light, guardada na NVS (namespace
  proprio "clima-ldr", sobrevive a OTA e ao reset de
  credenciais). Sem calibracao valida, light_pct e apenas a
  fracao bruta da escala do ADC e light_calibrated=false:
  nunca apresentado como percentual de luz de verdade.
  light=cal_reset apaga a calibracao.

  Modo noturno (v1.6.0): night=auto|on|off, persistido na
  NVS (namespace "clima-night", sobrevive a reboot, OTA e ao
  reset de credenciais), padrao auto. Em auto, entra no
  noturno com light_pct CALIBRADO abaixo de 5% por 30 s
  seguidos e sai acima de 10% por 10 s seguidos (histerese,
  sem piscar na fronteira). Sem calibracao valida, o auto
  nunca entra sozinho. No noturno: OLED com brilho minimo
  (dim, legivel de perto, sem apagar) e flash azul de
  publicacao apagado; vermelho de sem Wi-Fi, verde de
  conexao e roxo de OTA continuam (sao alerta/diagnostico,
  e a tela de OTA volta ao brilho normal). display=off
  manual vence o noturno; display=on volta ao comportamento
  do modo. Estado publica "night_mode" e "night_active".

  Confiabilidade (v1.7.0): watchdog supervisor + backoff de
  reconexao. Uma tarefa supervisora (wdtTask) vigia heartbeats
  de progresso do setup (60 s entre checkpoints), do loop
  (30 s; em OTA: teto absoluto de 360 s desde o inicio, 60 s
  sem progresso no download, 60 s na finalizacao), da tarefa
  MQTT (30 s; 120 s conectando) e da tarefa do display
  (30 s -- display travado reinicia a estacao, decisao
  consciente: I2C preso e falha de verdade, nao cosmetica).
  A supervisora e a unica inscrita no TWDT do core. Ao
  disparar, grava causa/idade/contadores em RTC, loga uma
  linha e reinicia; o estado publica wdt_armed, wdt_restarts
  (desde o power-on), wdt_last_cause, wdt_last_age_s e
  wdt_degraded. A partir de 4 restarts consecutivos os prazos
  nao-OTA multiplicam por 4 (degradado) ate um boot passar de
  15 min. Reconexoes com backoff e jitter de +-20%: Wi-Fi
  espera 15/30/30 s entre tentativas (do inicio), MQTT
  5/10/20/40/60 s apos falha (do fim; auth recusada vai
  direto para 60 s), publish falho repete em 2/4/8/10 s sem
  flood de Serial. Sucesso so zera a escada apos 60 s
  conectado (flap curto conta como falha). Contadores novos
  no estado: wifi_attempts, mqtt_attempts, publish_failures.
  Nada muda em topicos, comandos, OLED, noturno ou OTA.

  Movimento (v1.8.0): MPU-6050 opcional no mesmo I2C (0x68,
  AD0 em GND; INT no GPIO5 reservado, amostragem por polling a
  200 Hz em tarefa propria -- ISR nao evitaria a leitura I2C).
  Registradores diretos via Wire, sem biblioteca nova: accel
  +-2 g, gyro +-250 graus/s, DLPF 94/98 Hz, temperatura interna do
  chip. Publica mpu_ok, accel, gyro CORRIGIDO do bias de
  repouso (estimado so com o acelerometro em repouso; ver
  motion_detector.h), mpu_temp_c (interna, nunca ambiente),
  tilt_deg vs baseline, motion_state/evento e contadores
  (motion_baseline_count so anda ao aplicar baseline nova e
  motion_calibrate_fail_count so ao recusar/expirar calibracao
  pedida: confirmacao honesta p/ o painel; todos zeram no
  boot); evento forca publicacao imediata. Baseline de
  orientacao na NVS (namespace "clima-mpu"): auto-calibra apos
  3 s parado so se nao houver baseline salvo; motion=calibrate
  recalibra no proximo repouso de 1 s (prazo 10 s). Dois toques
  na protoboard alternam a pagina do OLED em ciclo (clima ->
  cubo 3D wireframe -> nivel de bolha/barras -> clima),
  acordando em brilho normal por ~30 s mesmo no noturno ou com
  display=off manual; dois toques de novo avancam e renovam a
  janela, e ao expirar volta ao clima restaurando
  brilho/dim/off anteriores. Cubo/nivel usam pitch/roll do
  acelerometro filtrado; yaw e omitido (sem magnetometro
  deriva). Um toque so e vibracao continua nao acordam.
  Sensibilidade (v1.8.3/v1.8.4): apos o 2o teste real
  ("ainda dificeis"), DLPF 44->94/98 Hz e polling 100->200 Hz
  p/ nao achatar o pico, limiar 0,11 g, intervalo 120..1000
  ms, duracao <=450 ms, jerk de subida >=2,8 g/s e direcao do
  pico parecida nos dois toques. No 3o teste (Serial
  2027-01-01 23:35) o toque real foi forte (0,38-0,39 g, jerk
  97-169 g/s) mas o ringing de ~700 ms fundia toque+cauda e
  rejeitava por duracao: a v1.8.4 fecha o candidato pelo vale
  pos-pico, usa vale relativo como pausa e ignora a cauda
  fraca sem apagar a sequencia (ver motion_detector.h).
  Candidato a toque
  >=0,08 g loga no Serial amp/jerk/duracao/intervalo/motivo
  (throttle 500 ms). Janela das paginas 15->30 s.
  Identidade (v1.8.1): WHO_AM_I 0x68 (genuino) ou 0x74 (clone
  compativel documentado; o modulo real responde 0x74) -- e so
  vira mpu_ok=true se a mediana de |a| pos-init ficar em
  0,5..1,5 g (trava contra clone de escala/mapa diferente).
  Sensor ausente/falhando: mpu_ok=false, motion_state=absent,
  accel/gyro/temp/tilt zerados no JSON sempre, estacao segue
  normal e tenta re-detectar a cada 5 s. Serial: linha
  [MPU6050] com as 7 medidas a ~1/s (ausente: 1x/30 s).
  Logica pura em motion_detector.h e oled_pages.h (simulacoes
  host em testes/). Health nao degrada sem o MPU: ele e
  opcional, como o OLED.

  Display OLED SSD1306 0,96" 128x64 (opcional), no mesmo
  barramento I2C do BME280 (0x3C, com busca em 0x3D): mostra
  temperatura, umidade, pressao e estado Wi-Fi/MQTT. Se o
  display nao estiver ligado, a estacao funciona normalmente.

  LED RGB de diagnostico (~10% de intensidade):
    vermelho piscando = sem Wi-Fi
    verde duas vezes  = conectou no Wi-Fi
    flash azul        = leitura publicada no MQTT
    roxo piscando     = atualizando via OTA

  Bibliotecas no Arduino IDE:
    - Adafruit BME280 Library
    - Adafruit Unified Sensor (dependencia)
    - Adafruit SSD1306
    - Adafruit GFX Library (dependencia)
    - PubSubClient (Nick O'Leary)
  HTTPClient, Update, Preferences (NVS) e mbedtls ja vem no
  core ESP32 do Arduino IDE; nada a instalar para o OTA/NVS.

  Placa: ESP32-S3 N16R8, Flash 16MB, PSRAM OPI,
  USB CDC On Boot Enabled, Monitor Serial em 115200.
  Segredos: secrets.h local (nao versionar) so para a primeira
  gravacao/migracao; depois vivem na NVS da placa e o firmware
  compila e atualiza sem secrets.h. Detalhes no README.
*/

#include <Arduino.h>
#include <Wire.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <PubSubClient.h>
#include <Adafruit_Sensor.h>
#include <Adafruit_BME280.h>
#include <Adafruit_GFX.h>
#include <Adafruit_SSD1306.h>
#include <time.h>
#include <string.h>
#include <esp_system.h>
#include <esp_attr.h>
#include <HTTPClient.h>
#include <Preferences.h>
#include <Update.h>
#include <mbedtls/sha256.h>
#if __has_include(<esp_ota_ops.h>)
#include <esp_ota_ops.h>
#define HAVE_ESP_OTA_OPS 1
#endif
#if __has_include(<esp_task_wdt.h>)
#include <esp_task_wdt.h>
#define HAVE_ESP_TASK_WDT 1
#endif

#include "config.h"
#include "motion_detector.h"
#include "oled_pages.h"

struct MotionShared;  // p/ prototipos automaticos do Arduino IDE

// secrets.h e OPCIONAL desde a v1.4.0: sem ele, o build e
// generico (dummy vazio, sem segredo nenhum) e as credenciais
// vem da NVS da placa. Com secrets.h real, a primeira boot
// migra os valores para a NVS. Os nomes das macros nao mudam:
// o secrets.h atual do dono compila como sempre.
#if __has_include("secrets.h")
#include "secrets.h"
#else
#define SECRETS_ARE_DUMMY 1
#endif

#ifndef WIFI_SSID
#define WIFI_SSID ""
#endif
#ifndef WIFI_PASSWORD
#define WIFI_PASSWORD ""
#endif
#ifndef MQTT_HOST
#define MQTT_HOST ""
#endif
#ifndef MQTT_PORT
#define MQTT_PORT 8883
#endif
#ifndef MQTT_USERNAME
#define MQTT_USERNAME ""
#endif
#ifndef MQTT_PASSWORD
#define MQTT_PASSWORD ""
#endif
#ifndef MQTT_TOPIC_PREFIX
#define MQTT_TOPIC_PREFIX "esp32-clima"
#endif

#define FIRMWARE_VERSION "1.8.4"

// --- Watchdog supervisor (v1.7.0): prazos de heartbeat ---
// A wdtTask avalia a cada 500 ms; comparacoes com (int32_t)
// para o wrap do millis nao disparar falso positivo.
static const uint32_t WDT_SETUP_DEADLINE_MS = 60000;
static const uint32_t WDT_LOOP_DEADLINE_MS = 30000;
static const uint32_t WDT_MQTT_DEADLINE_MS = 30000;
static const uint32_t WDT_MQTT_CONNECT_DEADLINE_MS = 120000;
static const uint32_t WDT_DISPLAY_DEADLINE_MS = 30000;
static const uint32_t WDT_MPU_DEADLINE_MS = 10000;  // tarefa a 200 Hz: 10 s e folga larga
static const uint32_t WDT_START_DEADLINE_MS = 10000;
static const uint32_t WDT_OTA_STALL_MS = 60000;
static const uint32_t WDT_OTA_FINALIZE_MS = 60000;
static const uint32_t WDT_OTA_ABSOLUTE_MS = 360000;
static const uint32_t WDT_STABLE_BOOT_MS = 15UL * 60UL * 1000UL;
static const uint32_t WDT_DEGRADED_AFTER = 4;  // restarts seguidos

// --- Backoff de reconexao (v1.7.0) ---
// Esperas base por falha consecutiva (teto na ultima), jitter
// de +-20% com clamp. Dono unico do estado: a tarefa MQTT.
static const uint32_t WIFI_BACKOFF_MS[] = {15000, 30000, 30000};
static const uint32_t MQTT_BACKOFF_MS[] = {5000, 10000, 20000, 40000, 60000};
static const uint32_t PUBLISH_BACKOFF_MS[] = {2000, 4000, 8000, 10000};
static const uint32_t BACKOFF_STABLE_MS = 60000;  // p/ zerar a escada

// Declaracoes antecipadas: os prototipos automaticos do Arduino
// IDE sao gerados no topo e precisam conhecer estes tipos.
struct WdtRtc;
struct WdtSnapshot;
struct Backoff;
enum WdtCause : int;
enum MqttConnectResult : int;
static bool timeValid();

static const char MQTT_ROOT_CA[] = R"EOF(
-----BEGIN CERTIFICATE-----
MIIFazCCA1OgAwIBAgIRAIIQz7DSQONZRGPgu2OCiwAwDQYJKoZIhvcNAQELBQAw
TzELMAkGA1UEBhMCVVMxKTAnBgNVBAoTIEludGVybmV0IFNlY3VyaXR5IFJlc2Vh
cmNoIEdyb3VwMRUwEwYDVQQDEwxJU1JHIFJvb3QgWDEwHhcNMTUwNjA0MTEwNDM4
WhcNMzUwNjA0MTEwNDM4WjBPMQswCQYDVQQGEwJVUzEpMCcGA1UEChMgSW50ZXJu
ZXQgU2VjdXJpdHkgUmVzZWFyY2ggR3JvdXAxFTATBgNVBAMTDElTUkcgUm9vdCBY
MTCCAiIwDQYJKoZIhvcNAQEBBQADggIPADCCAgoCggIBAK3oJHP0FDfzm54rVygc
h77ct984kIxuPOZXoHj3dcKi/vVqbvYATyjb3miGbESTtrFj/RQSa78f0uoxmyF+
0TM8ukj13Xnfs7j/EvEhmkvBioZxaUpmZmyPfjxwv60pIgbz5MDmgK7iS4+3mX6U
A5/TR5d8mUgjU+g4rk8Kb4Mu0UlXjIB0ttov0DiNewNwIRt18jA8+o+u3dpjq+sW
T8KOEUt+zwvo/7V3LvSye0rgTBIlDHCNAymg4VMk7BPZ7hm/ELNKjD+Jo2FR3qyH
B5T0Y3HsLuJvW5iB4YlcNHlsdu87kGJ55tukmi8mxdAQ4Q7e2RCOFvu396j3x+UC
B5iPNgiV5+I3lg02dZ77DnKxHZu8A/lJBdiB3QW0KtZB6awBdpUKD9jf1b0SHzUv
KBds0pjBqAlkd25HN7rOrFleaJ1/ctaJxQZBKT5ZPt0m9STJEadao0xAH0ahmbWn
OlFuhjuefXKnEgV4We0+UXgVCwOPjdAvBbI+e0ocS3MFEvzG6uBQE3xDk3SzynTn
jh8BCNAw1FtxNrQHusEwMFxIt4I7mKZ9YIqioymCzLq9gwQbooMDQaHWBfEbwrbw
qHyGO0aoSCqI3Haadr8faqU9GY/rOPNk3sgrDQoo//fb4hVC1CLQJ13hef4Y53CI
rU7m2Ys6xt0nUW7/vGT1M0NPAgMBAAGjQjBAMA4GA1UdDwEB/wQEAwIBBjAPBgNV
HRMBAf8EBTADAQH/MB0GA1UdDgQWBBR5tFnme7bl5AFzgAiIyBpY9umbbjANBgkq
hkiG9w0BAQsFAAOCAgEAVR9YqbyyqFDQDLHYGmkgJykIrGF1XIpu+ILlaS/V9lZL
ubhzEFnTIZd+50xx+7LSYK05qAvqFyFWhfFQDlnrzuBZ6brJFe+GnY+EgPbk6ZGQ
3BebYhtF8GaV0nxvwuo77x/Py9auJ/GpsMiu/X1+mvoiBOv/2X/qkSsisRcOj/KK
NFtY2PwByVS5uCbMiogziUwthDyC3+6WVwW6LLv3xLfHTjuCvjHIInNzktHCgKQ5
ORAzI4JMPJ+GslWYHb4phowim57iaztXOoJwTdwJx4nLCgdNbOhdjsnvzqvHu7Ur
TkXWStAmzOVyyghqpZXjFaH3pO3JLF+l+/+sKAIuvtd7u+Nxe5AW0wdeRlN8NwdC
jNPElpzVmbUq4JUagEiuTDkHzsxHpFKVK7q4+63SM1N95R1NbdWhscdCb+ZAJzVc
oyi3B43njTOQ5yOf+1CceWxG1bQVs5ZufpsMljq4Ui0/1lvh+wjChP4kqKOJ2qxq
4RgqsahDYVvTH9w7jXbyLeiNdd8XM2w9U/t7y0Ff/9yi0GE44Za4rF2LN9d11TPA
mRGunUHBcnWEvgJBQl9nJEiU0Zsnvgc/ubhPgXRR4Xq37Z0j4r7g1SgEEzwxA57d
emyPxgcYxn/eR44/KJ4EBs+lVDR3veyJm+kXQ99b21/+jh5Xos1AnX5iItreGCc=
-----END CERTIFICATE-----
)EOF";

struct Reading {
  bool sensorOk = false;
  uint8_t i2cAddress = 0;
  float temperatureC = NAN;
  float humidityPct = NAN;
  float pressureHpa = NAN;
  float altitudeM = NAN;
  uint32_t sequence = 0;
  time_t epoch = 0;
  uint32_t readAtMs = 0;  // millis() da ultima leitura valida (0 = nunca)
  int lightRaw = -1;      // ADC do LDR, media de amostras (-1 = ainda nao leu)
  float lightPct = NAN;   // 0..100 (calibrado ou fracao bruta, ver lightCalibrated)
  bool lightCalibrated = false;
};

struct Command {
  uint8_t type;  // 1=status, 2=interval, 3=display, 4=ota, 5=light cal (1=dark, 2=light, 0=reset), 6=night (0=auto, 1=on, 2=off), 7=motion calibrate
  int value;
  char url[384];     // somente OTA: URL HTTPS do .bin
  char sha256[65];   // somente OTA: SHA-256 esperado, 64 hex minusculos
};

static Adafruit_BME280 bme;
static Adafruit_SSD1306 oled(128, 64, &Wire, -1);
static bool oledOk = false;
static volatile bool displayOn = true;  // comando display=on/off
static Reading latest;
static SemaphoreHandle_t readingMutex = nullptr;
// BME280 e OLED dividem o barramento I2C: toda operacao no
// barramento (sensor no loop, display na tarefa dele) passa
// por este mutex para nao colidir no meio de uma transacao.
static SemaphoreHandle_t i2cMutex = nullptr;
static volatile bool mqttOnline = false;
static QueueHandle_t commandQueue = nullptr;
static volatile uint32_t publishIntervalS = DEFAULT_PUBLISH_INTERVAL_S;
static volatile bool forcePublish = true;
static volatile uint32_t mqttReconnects = 0;
static volatile uint32_t wifiReconnects = 0;
static volatile uint32_t sensorErrors = 0;
static volatile uint32_t wifiAttempts = 0;
static volatile uint32_t mqttAttempts = 0;
static volatile uint32_t publishFailures = 0;
static bool wifiWasConnected = false;
static bool wifiEverConnected = false;
static bool mqttEverConnected = false;

// --- LDR: iluminacao ambiente (v1.5.0) ---
// Divisor: 3V3 -> LDR -> GPIO4 (ADC1) -> 10k -> GND.
// GPIO4 e ADC1 (funciona com Wi-Fi ligado; ADC2 nao), nao e
// pino de strapping, nao e USB (19/20), nao e I2C (8/9) nem
// PSRAM octal (35/36/37). GPIO5/6/7 tambem serviriam.
// Calibracao na NVS, namespace proprio para o reset de
// credenciais (namespace "clima") nao apagar os pontos.
static volatile int lightCalDark = -1;   // raw no escuro total
static volatile int lightCalLight = -1;  // raw na luz total
static const int LIGHT_MIN_SPAN = 200;   // span minimo p/ calibrar

static bool lightCalibratedNow() {
  return lightCalDark >= 0 && lightCalLight > lightCalDark &&
         (lightCalLight - lightCalDark) >= LIGHT_MIN_SPAN;
}

static float lightPercent(int raw) {
  if (raw < 0) return NAN;
  float pct;
  if (lightCalibratedNow()) {
    pct = (float)(raw - lightCalDark) * 100.0f /
          (float)(lightCalLight - lightCalDark);
  } else {
    pct = (float)raw * 100.0f / 4095.0f;  // fracao bruta, nao e luz calibrada
  }
  if (pct < 0.0f) pct = 0.0f;
  if (pct > 100.0f) pct = 100.0f;
  return pct;
}

// Media de 16 amostras com descarte da primeira (o ADC do
// ESP32-S3 tem ruido e nao-linearidade; media simples ja
// estabiliza o percentual sem esconder mudanca real).
static int readLightRaw() {
  (void)analogRead(LDR_ADC_PIN);
  uint32_t sum = 0;
  const int samples = 16;
  for (int i = 0; i < samples; i++) {
    sum += (uint32_t)analogRead(LDR_ADC_PIN);
    delayMicroseconds(200);
  }
  return (int)(sum / samples);
}

static void loadLightCalibration() {
  Preferences prefs;
  if (!prefs.begin("clima-ldr", true)) return;
  lightCalDark = prefs.getInt("cal_dark", -1);
  lightCalLight = prefs.getInt("cal_light", -1);
  prefs.end();
  Serial.printf("[LDR] calibracao: escuro=%d claro=%d (%s)\n",
                lightCalDark, lightCalLight,
                lightCalibratedNow() ? "calibrado" : "sem calibracao valida");
}

// Aplica um ponto de calibracao com leitura fresca. Recusa
// ponto que destruiria o span (ex.: cal_light no escuro),
// para um comando errado nao apagar calibracao boa.
static bool applyLightCalibration(int which) {  // 1=dark, 2=light, 0=reset
  Preferences prefs;
  if (which == 0) {
    if (!prefs.begin("clima-ldr", false)) return false;
    prefs.clear();
    prefs.end();
    lightCalDark = -1;
    lightCalLight = -1;
    Serial.println("[LDR] calibracao apagada");
    return true;
  }
  int raw = readLightRaw();
  int dark = (which == 1) ? raw : lightCalDark;
  int light = (which == 2) ? raw : lightCalLight;
  if (dark >= 0 && light >= 0 && light - dark < LIGHT_MIN_SPAN) {
    Serial.printf("[LDR] calibracao recusada: span %d < %d (escuro=%d claro=%d, raw=%d)\n",
                  light - dark, LIGHT_MIN_SPAN, dark, light, raw);
    return false;
  }
  if (!prefs.begin("clima-ldr", false)) return false;
  prefs.putInt(which == 1 ? "cal_dark" : "cal_light", raw);
  prefs.end();
  if (which == 1) lightCalDark = raw; else lightCalLight = raw;
  Serial.printf("[LDR] %s calibrado em raw=%d (escuro=%d claro=%d, %s)\n",
                which == 1 ? "escuro" : "claro", raw,
                lightCalDark, lightCalLight,
                lightCalibratedNow() ? "calibrado" : "falta o outro ponto");
  return true;
}

// --- Modo noturno (v1.6.0) ---
// nightMode: 0=auto (padrao), 1=on (forcado), 2=off (nunca).
// nightActive e o estado efetivo agora (OLED dim + sem flash
// azul). Persistido em namespace proprio da NVS.
static volatile int nightMode = 0;
static volatile bool nightActive = false;
static const float NIGHT_ENTER_PCT = 5.0f;   // entra abaixo disto
static const float NIGHT_EXIT_PCT = 10.0f;   // sai acima disto
static const uint32_t NIGHT_ENTER_MS = 30000;  // escuro sustentado
static const uint32_t NIGHT_EXIT_MS = 10000;   // claro sustentado
static uint32_t nightDarkSinceMs = 0;   // 0 = nao esta contando
static uint32_t nightLightSinceMs = 0;

static const char *nightModeText() {
  if (nightMode == 1) return "on";
  if (nightMode == 2) return "off";
  return "auto";
}

static void loadNightMode() {
  Preferences prefs;
  if (prefs.begin("clima-night", true)) {
    int stored = prefs.getInt("night_mode", 0);
    prefs.end();
    if (stored >= 0 && stored <= 2) nightMode = stored;
  }
  nightActive = (nightMode == 1);
  Serial.printf("[NIGHT] modo=%s ativo=%s\n", nightModeText(),
                nightActive ? "sim" : "nao");
}

static void setNightActive(bool active, const char *why) {
  if (nightActive == active) return;
  nightActive = active;
  forcePublish = true;  // painel ve a transicao na hora
  Serial.printf("[NIGHT] %s (%s)\n", active ? "entrou no noturno" : "saiu do noturno", why);
}

// Avaliado a cada leitura do LDR (2 s). So percentual
// calibrado conta: sem calibracao, auto nao entra sozinho.
static void evaluateNight(float pct, bool calibrated) {
  if (nightMode == 1) { setNightActive(true, "night=on"); return; }
  if (nightMode == 2) { setNightActive(false, "night=off"); return; }
  if (!calibrated || isnan(pct)) {
    nightDarkSinceMs = 0;
    nightLightSinceMs = 0;
    setNightActive(false, "sem calibracao");
    return;
  }
  uint32_t now = millis();
  if (pct < NIGHT_ENTER_PCT) {
    nightLightSinceMs = 0;
    if (!nightActive) {
      if (nightDarkSinceMs == 0) nightDarkSinceMs = now;
      else if (now - nightDarkSinceMs >= NIGHT_ENTER_MS)
        setNightActive(true, "escuro sustentado");
    }
  } else if (pct > NIGHT_EXIT_PCT) {
    nightDarkSinceMs = 0;
    if (nightActive) {
      if (nightLightSinceMs == 0) nightLightSinceMs = now;
      else if (now - nightLightSinceMs >= NIGHT_EXIT_MS)
        setNightActive(false, "claro sustentado");
    }
  } else {
    // Zona morta da histerese: mantem o estado, zera contagens.
    nightDarkSinceMs = 0;
    nightLightSinceMs = 0;
  }
}

static void applyNightMode(int mode) {  // 0=auto, 1=on, 2=off
  nightMode = mode;
  nightDarkSinceMs = 0;
  nightLightSinceMs = 0;
  Preferences prefs;
  if (prefs.begin("clima-night", false)) {
    prefs.putInt("night_mode", mode);
    prefs.end();
  }
  // on/off valem na hora; auto reavalia pelas regras (mantem o
  // estado atual ate a condicao sustentada de entrada/saida).
  if (mode == 1) setNightActive(true, "night=on");
  if (mode == 2) setNightActive(false, "night=off");
  Serial.printf("[NIGHT] modo=%s ativo=%s\n", nightModeText(),
                nightActive ? "sim" : "nao");
}


// --- MPU-6050: movimento (v1.8.0) ---
// Mesmo I2C do BME280/OLED (SDA GPIO8, SCL GPIO9), endereco 0x68
// (AD0 em GND), INT no GPIO5 reservado: a amostragem e por
// polling a 200 Hz em tarefa propria, porque o dado teria de ser
// lido por I2C de qualquer jeito e ISR + fila so somaria pecas.
// Registradores diretos via Wire, sem biblioteca nova. Toda
// transacao passa pelo i2cMutex (timeout curto: amostra perdida
// e melhor que travar display/sensor) e o timeout padrao do
// Wire (50 ms) limita cada transacao. A deteccao em si e a
// logica pura de motion_detector.h; aqui ficam I2C, NVS, Serial
// e a publicacao do estado compartilhado.
struct MotionShared {
  bool ok = false;
  float ax = 0, ay = 0, az = 0;      // g
  float gx = 0, gy = 0, gz = 0;      // graus/s
  float tempC = 0;                   // interna do chip, nao ambiente
  float tiltDeg = 0;
  int state = MOTION_ABSENT;
  int event = MOTION_EV_NONE;
  uint32_t eventEpoch = 0;
  uint32_t eventsTotal = 0, movedCount = 0, fallCount = 0, doubleTapCount = 0;
  uint32_t baselineCount = 0, calibrateFailCount = 0;
  bool baselineOk = false;
  float filtAx = 0, filtAy = 0, filtAz = 0;  // EMA p/ cubo/nivel (nao vai ao JSON)
};
static MotionShared motionShared;
static SemaphoreHandle_t motionMutex = nullptr;
static MotionDetector motionDet;  // dono: mpuTask (setup so semeia baseline)
static volatile bool motionCalibrateRequest = false;
// Paginas do OLED por dois toques (clima/cubo/nivel, janela de
// 30 s em brilho normal mesmo no noturno/display=off). Guardado
// pelo motionMutex: mpuTask avanca, displayTask le e expira.
static OledPages oledPages;

static const char *motionStateText(int state) {
  switch (state) {
    case MOTION_MOVED: return "moved";
    case MOTION_TILTED: return "tilted";
    case MOTION_FALL: return "fall";
    case MOTION_ABSENT: return "absent";
    default: return "still";
  }
}
static const char *motionEventText(int event) {
  switch (event) {
    case MOTION_EV_MOVED: return "moved";
    case MOTION_EV_TILTED: return "tilted";
    case MOTION_EV_FALL: return "fall";
    case MOTION_EV_DOUBLE_TAP: return "double_tap";
    default: return "none";
  }
}

// Baseline salvo (namespace proprio; sobrevive a OTA e ao reset
// de credenciais). Chamado no setup, antes da mpuTask existir.
static void loadMotionBaseline() {
  Preferences prefs;
  if (!prefs.begin("clima-mpu", true)) return;
  bool ok = prefs.getBool("base_ok", false);
  float x = prefs.getFloat("base_x", 0);
  float y = prefs.getFloat("base_y", 0);
  float z = prefs.getFloat("base_z", 1);
  prefs.end();
  float m = sqrtf(x * x + y * y + z * z);
  if (ok && m > 0.8f && m < 1.2f) {
    motionDet.baseX = x / m; motionDet.baseY = y / m; motionDet.baseZ = z / m;
    motionDet.baselineOk = true;
    Serial.printf("[MPU6050] baseline da NVS: x=%.3f y=%.3f z=%.3f\n",
                  motionDet.baseX, motionDet.baseY, motionDet.baseZ);
  } else {
    Serial.println("[MPU6050] sem baseline salvo; auto-calibra apos 3 s parado");
  }
}

static void saveMotionBaseline() {
  Preferences prefs;
  if (!prefs.begin("clima-mpu", false)) return;
  prefs.putFloat("base_x", motionDet.baseX);
  prefs.putFloat("base_y", motionDet.baseY);
  prefs.putFloat("base_z", motionDet.baseZ);
  prefs.putBool("base_ok", true);  // marcador por ultimo
  prefs.end();
}

// Uma transacao I2C curta sob o mutex compartilhado.
static bool mpuWriteReg(uint8_t reg, uint8_t value) {
  if (xSemaphoreTake(i2cMutex, pdMS_TO_TICKS(50)) != pdTRUE) return false;
  Wire.beginTransmission(MPU6050_I2C_ADDRESS);
  Wire.write(reg);
  Wire.write(value);
  bool ok = Wire.endTransmission() == 0;
  xSemaphoreGive(i2cMutex);
  return ok;
}
static bool mpuReadRegs(uint8_t reg, uint8_t *buf, size_t len,
                        bool *mutexTimeout = nullptr) {
  if (mutexTimeout) *mutexTimeout = false;
  if (xSemaphoreTake(i2cMutex, pdMS_TO_TICKS(20)) != pdTRUE) {
    // Contencao (ex.: frame do OLED a 400 kHz levando ~23 ms)
    // nao e sensor sumido: quem chama nao conta como falha.
    if (mutexTimeout) *mutexTimeout = true;
    return false;
  }
  Wire.beginTransmission(MPU6050_I2C_ADDRESS);
  Wire.write(reg);
  bool ok = Wire.endTransmission(false) == 0 &&
            Wire.requestFrom((uint8_t)MPU6050_I2C_ADDRESS, len) == len;
  if (ok) {
    for (size_t i = 0; i < len; i++) buf[i] = (uint8_t)Wire.read();
  }
  xSemaphoreGive(i2cMutex);
  return ok;
}

// Motivo da recusa do mpuInit, p/ o log dizer a verdade:
// ausente de verdade x ID desconhecido x sanidade reprovada.
enum MpuInitFail {
  MPU_INIT_OK = 0, MPU_INIT_NO_RESPONSE, MPU_INIT_BAD_ID,
  MPU_INIT_IMPLAUSIBLE
};

// WHO_AM_I + wake + faixas/DLPF + sanidade. Falso = ausente,
// clone desconhecido ou leitura implausivel: a estacao segue
// sem ele e tenta de novo em 5 s. IDs aceitos e faixa de
// sanidade: ver mpuWhoAmIAccepted/mpuAccelMagnitudePlausible
// em motion_detector.h (genuino 0x68; clone documentado 0x74,
// o do modulo real -- v1.8.1).
static bool mpuInit(uint8_t *whoAmIOut, int *failOut,
                    float *magnitudeOut) {
  if (whoAmIOut) *whoAmIOut = 0;
  if (failOut) *failOut = MPU_INIT_NO_RESPONSE;
  if (magnitudeOut) *magnitudeOut = 0;
  uint8_t who = 0;
  if (!mpuReadRegs(0x75, &who, 1)) return false;  // WHO_AM_I
  if (whoAmIOut) *whoAmIOut = who;
  if (!mpuWhoAmIAccepted(who)) {
    if (failOut) *failOut = MPU_INIT_BAD_ID;
    return false;
  }
  if (!mpuWriteReg(0x6B, 0x80)) return false;  // PWR_MGMT_1: reset
  vTaskDelay(pdMS_TO_TICKS(100));  // sem segurar o mutex
  wdtBeatMpu();
  if (!mpuWriteReg(0x6B, 0x01)) return false;  // acorda, PLL do gyro X
  vTaskDelay(pdMS_TO_TICKS(10));
  bool ok = mpuWriteReg(0x19, 4) &&     // SMPLRT_DIV: 1 kHz/5 = 200 Hz
            mpuWriteReg(0x1A, 2) &&     // CONFIG: DLPF 94/98 Hz (v1.8.3)
            mpuWriteReg(0x1B, 0x00) &&  // GYRO_CONFIG: +-250 graus/s
            mpuWriteReg(0x1C, 0x00) &&  // ACCEL_CONFIG: +-2 g
            mpuWriteReg(0x37, 0x00) &&  // INT_PIN_CFG: push-pull, ativo alto
            mpuWriteReg(0x38, 0x00);    // INT_ENABLE: polling, sem IRQ
  if (!ok) return false;
  // Sanidade: mediana da magnitude de 5 amostras (20 ms entre
  // elas, sem segurar o mutex) dentro de 0,5..1,5 g. Clone com
  // escala errada ou leitura zerada nao vira mpu_ok=true; um
  // tranco isolado nao reprova (mediana), e se a estacao
  // estiver sendo chacoalhada a re-deteccao em 5 s tenta de
  // novo ate passar.
  float mags[5];
  int got = 0;
  for (int i = 0; i < 5; i++) {
    uint8_t raw[14];
    if (mpuReadRegs(0x3B, raw, sizeof(raw))) {  // ACCEL_XOUT_H..
      auto be16 = [&](int j) {
        return (int16_t)(((uint16_t)raw[j] << 8) | raw[j + 1]);
      };
      float ax = be16(0) / 16384.0f, ay = be16(2) / 16384.0f,
            az = be16(4) / 16384.0f;
      mags[got++] = sqrtf(ax * ax + ay * ay + az * az);
    }
    if (i < 4) vTaskDelay(pdMS_TO_TICKS(20));
  }
  if (got < 3) return false;  // nem ler direito conseguiu
  for (int i = 1; i < got; i++) {  // insertion sort, n<=5
    float v = mags[i];
    int j = i - 1;
    while (j >= 0 && mags[j] > v) { mags[j + 1] = mags[j]; j--; }
    mags[j + 1] = v;
  }
  float median = mags[got / 2];
  if (magnitudeOut) *magnitudeOut = median;
  if (!mpuAccelMagnitudePlausible(median)) {
    if (failOut) *failOut = MPU_INIT_IMPLAUSIBLE;
    return false;
  }
  if (failOut) *failOut = MPU_INIT_OK;
  return true;
}

static void motionPublishShared(bool ok, const MotionSample *s, float tempC,
                                bool hasEvent, uint32_t eventEpoch) {
  if (xSemaphoreTake(motionMutex, pdMS_TO_TICKS(20)) != pdTRUE) return;
  motionShared.ok = ok;
  if (ok && s) {
    motionShared.ax = s->ax; motionShared.ay = s->ay; motionShared.az = s->az;
    // Gyro publicado e o corrigido do bias, nao o cru do chip.
    motionShared.gx = motionDet.corrGx;
    motionShared.gy = motionDet.corrGy;
    motionShared.gz = motionDet.corrGz;
    motionShared.tempC = tempC;
    motionShared.tiltDeg = motionDet.tiltDeg;
    motionShared.state = motionDet.state;
    motionShared.filtAx = motionDet.emaX;
    motionShared.filtAy = motionDet.emaY;
    motionShared.filtAz = motionDet.emaZ;
  } else {
    // Sem sensor: numeros zerados sempre (nao so no boot), para
    // leitura velha nunca sair como se fosse atual.
    motionShared.ax = motionShared.ay = motionShared.az = 0;
    motionShared.gx = motionShared.gy = motionShared.gz = 0;
    motionShared.tempC = 0;
    motionShared.tiltDeg = 0;
    motionShared.filtAx = motionShared.filtAy = motionShared.filtAz = 0;
    motionShared.state = MOTION_ABSENT;
  }
  motionShared.event = motionDet.lastEvent;
  if (hasEvent) motionShared.eventEpoch = eventEpoch;  // 0 = sem relogio
  motionShared.eventsTotal = motionDet.eventsTotal;
  motionShared.movedCount = motionDet.movedCount;
  motionShared.fallCount = motionDet.fallCount;
  motionShared.doubleTapCount = motionDet.doubleTapCount;
  motionShared.baselineCount = motionDet.baselineCount;
  motionShared.calibrateFailCount = motionDet.calibrateFailCount;
  motionShared.baselineOk = motionDet.baselineOk;
  xSemaphoreGive(motionMutex);
}

static void mpuTask(void *parameter) {
  (void)parameter;
  wdtBeatMpu();
  bool present = false;
  uint32_t nextRetryMs = 0;      // re-deteccao quando ausente
  uint32_t lastAbsentLogMs = 0;
  uint32_t lastSerialMs = 0;     // linha de medidas a ~1/s
  uint32_t lastTapLogSeq = 0, lastTapLogMs = 0, tapLogsSuppressed = 0;
  int failStreak = 0;
  TickType_t lastWake = xTaskGetTickCount();

  for (;;) {
    wdtBeatMpu();
    uint32_t now = millis();

    if (motionCalibrateRequest) {
      motionCalibrateRequest = false;
      if (present) {
        motionRequestCalibrate(motionDet, now);
        Serial.println("[MPU6050] calibracao pedida: deixe a estacao parada por 1 s");
      } else {
        motionRefuseCalibrate(motionDet);  // conta p/ o painel confirmar
        motionPublishShared(false, nullptr, 0, false, 0);
        Serial.println("[MPU6050] calibracao recusada: sensor ausente (mpu_ok=false)");
        forcePublish = true;
      }
    }

    if (!present) {
      if ((int32_t)(now - nextRetryMs) >= 0) {
        uint8_t who = 0;
        int initFail = MPU_INIT_NO_RESPONSE;
        float magnitude = 0;
        present = mpuInit(&who, &initFail, &magnitude);
        nextRetryMs = millis() + 5000;
        if (present) {
          failStreak = 0;
          motionResetAfterRedetect(motionDet);  // EMA/bias velhos nao valem
          Serial.printf("[MPU6050] encontrado em I2C 0x%02X (WHO_AM_I=0x%02X "
                        "aceito%s, |a|=%.2fg, INT=GPIO%d reservado, "
                        "polling 200 Hz)\n",
                        MPU6050_I2C_ADDRESS, who,
                        (who & 0xFE) == 0x74 ? ", clone compativel" : "",
                        magnitude, MPU6050_INT_PIN);
          forcePublish = true;
        } else {
          motionPublishShared(false, nullptr, 0, false, 0);
          if (lastAbsentLogMs == 0 || now - lastAbsentLogMs >= 30000) {
            lastAbsentLogMs = now;
            if (initFail == MPU_INIT_BAD_ID) {
              Serial.printf("[MPU6050] ausente (mpu_ok=false): WHO_AM_I=0x%02X "
                            "inesperado em 0x%02X\n", who, MPU6050_I2C_ADDRESS);
            } else if (initFail == MPU_INIT_IMPLAUSIBLE) {
              Serial.printf("[MPU6050] ausente (mpu_ok=false): WHO_AM_I=0x%02X "
                            "aceito, mas |a|=%.2fg fora de 0,5..1,5g "
                            "(escala/mapa incompativel?)\n", who, magnitude);
            } else {
              Serial.println("[MPU6050] ausente (mpu_ok=false)");
            }
          }
        }
      }
      // Espera fatiada: heartbeat fresco e calibrate responsivo.
      vTaskDelay(pdMS_TO_TICKS(100));
      lastWake = xTaskGetTickCount();
      continue;
    }

    uint8_t raw[14];
    bool mutexTimeout = false;
    if (!mpuReadRegs(0x3B, raw, sizeof(raw), &mutexTimeout)) {
      // Timeout de mutex e contencao, nao falha do sensor.
      // Falha de verdade: 50 seguidas (0,5 s) = sensor sumiu:
      // volta ao ciclo de re-deteccao.
      if (!mutexTimeout && ++failStreak >= 50) {
        present = false;
        if (motionDet.calibratePending) {
          motionRefuseCalibrate(motionDet);  // sumiu no meio: falha contada
        }
        nextRetryMs = millis() + 5000;
        lastAbsentLogMs = 0;
        motionPublishShared(false, nullptr, 0, false, 0);
        forcePublish = true;
        Serial.println("[MPU6050] parou de responder; nova deteccao em 5 s");
      }
      vTaskDelayUntil(&lastWake, pdMS_TO_TICKS(5));
      continue;
    }
    failStreak = 0;
    auto be16 = [&](int i) {
      return (int16_t)(((uint16_t)raw[i] << 8) | raw[i + 1]);
    };
    MotionSample s;
    s.ax = be16(0) / 16384.0f;   // +-2 g
    s.ay = be16(2) / 16384.0f;
    s.az = be16(4) / 16384.0f;
    float tempC = be16(6) / 340.0f + 36.53f;  // interna do chip
    s.gx = be16(8) / 131.0f;     // +-250 graus/s
    s.gy = be16(10) / 131.0f;
    s.gz = be16(12) / 131.0f;

    int fired = motionStep(motionDet, s, now);
    if (motionDet.baselineChanged) {
      saveMotionBaseline();
      Serial.printf("[MPU6050] baseline calibrado: x=%.3f y=%.3f z=%.3f\n",
                    motionDet.baseX, motionDet.baseY, motionDet.baseZ);
      forcePublish = true;
    }
    if (motionDet.calibrateFailed) {
      Serial.println("[MPU6050] calibracao nao feita: estacao nao ficou parada");
      forcePublish = true;
    }
    if (fired) {
      if (fired & MOTION_BIT_DOUBLE_TAP) {
        // Avanca a pagina (clima/cubo/nivel) e renova os 30 s
        // em brilho normal, mesmo no noturno/display=off.
        int page = OLED_PAGE_CLIMA;
        if (xSemaphoreTake(motionMutex, pdMS_TO_TICKS(20)) == pdTRUE) {
          oledPagesDoubleTap(oledPages, now);
          page = oledPages.page;
          xSemaphoreGive(motionMutex);
        }
        Serial.printf("[OLED] dois toques: pagina=%s por 30 s\n",
                      oledPageName(page));
      }
      Serial.printf("[MPU6050] evento=%s estado=%s tilt=%.1f graus\n",
                    motionEventText(motionDet.lastEvent),
                    motionStateText(motionDet.state), motionDet.tiltDeg);
      forcePublish = true;  // respeita o backoff de publish existente
    }
    // Candidato a toque (v1.8.4): amp/jerk/motivo no Serial,
    // no maximo 1 linha a cada 500 ms (vibracao nao inunda;
    // suprimidos sao contados e ditos na proxima linha).
    if (motionDet.tapLogSeq != lastTapLogSeq) {
      lastTapLogSeq = motionDet.tapLogSeq;
      if (now - lastTapLogMs >= 500) {
        lastTapLogMs = now;
        Serial.printf("[MPU6050] toque candidato: amp=%.2fg "
                      "jerk=%.1fg/s dur=%lums intervalo=%lums "
                      "motivo=%s%s\n",
                      motionDet.tapLogAmp, motionDet.tapLogJerk,
                      (unsigned long)motionDet.tapLogDurationMs,
                      (unsigned long)motionDet.tapLogIntervalMs,
                      tapLogReasonText(motionDet.tapLogReason),
                      tapLogsSuppressed ? " (linhas suprimidas antes)" : "");
        tapLogsSuppressed = 0;
      } else {
        tapLogsSuppressed++;
      }
    }
    motionPublishShared(true, &s, tempC, fired != 0,
                        fired && timeValid() ? (uint32_t)time(nullptr) : 0);

    if (now - lastSerialMs >= 1000) {
      lastSerialMs = now;
      Serial.printf("[MPU6050] ax=%.2fg ay=%.2fg az=%.2fg "
                    "gx=%.1f°/s gy=%.1f°/s gz=%.1f°/s temp_chip=%.1f°C "
                    "estado=%s tilt=%.1f\n",
                    s.ax, s.ay, s.az, motionDet.corrGx, motionDet.corrGy,
                    motionDet.corrGz, tempC,
                    motionStateText(motionDet.state), motionDet.tiltDeg);
    }
    vTaskDelayUntil(&lastWake, pdMS_TO_TICKS(5));  // 200 Hz
  }
}

// LED RGB da placa (GPIO48 nas DevKit ESP32-S3), controlado por
// tarefa propria para nunca bloquear MQTT/Wi-Fi:
// - sem Wi-Fi: pisca vermelho;
// - ao conectar no Wi-Fi: pisca verde duas vezes;
// - conectado: flash azul a ~10% a cada publicacao MQTT.
static volatile uint32_t blueFlashRequests = 0;

// Estado do OTA, publicado no JSON de state (campo "ota").
// O download roda no loop(), fora da tarefa MQTT, para o MQTT
// continuar publicando o progresso enquanto baixa.
static volatile int otaState = 0;  // 0=idle, 1=downloading, 2=error
static volatile int otaProgress = 0;  // 0..100; -1 = total desconhecido (chunked)
static volatile int otaDownloadedKb = 0;  // KB baixados (progresso sem total)
static char otaError[48] = "";
static SemaphoreHandle_t otaMutex = nullptr;
static volatile bool otaPending = false;
static volatile bool otaRunning = false;
static char otaUrl[384] = "";
static char otaSha256[65] = "";
// Freios do OTA: cooldown de 10 min entre tentativas (vale para
// falha neste boot via millis e para sucesso via epoch guardado
// em RTC, que sobrevive ao restart pos-OTA) e heap minimo
// observado durante o download, publicado no estado.
static const uint32_t OTA_COOLDOWN_MS = 10UL * 60UL * 1000UL;
static const uint32_t OTA_DEADLINE_MS = 5UL * 60UL * 1000UL;
static const uint32_t OTA_MIN_HEAP = 80UL * 1024UL;
static volatile bool otaAttempted = false;
static volatile uint32_t otaLastAttemptMs = 0;
static volatile uint32_t otaHeapMin = 0;
static RTC_DATA_ATTR uint32_t otaLastAttemptEpoch = 0;

static const char* otaStateText() {
  if (otaState == 1) return "downloading";
  if (otaState == 2) return "error";
  return "idle";
}

static void setOtaError(const char *text) {
  if (otaMutex && xSemaphoreTake(otaMutex, pdMS_TO_TICKS(10)) == pdTRUE) {
    snprintf(otaError, sizeof(otaError), "%s", text);
    xSemaphoreGive(otaMutex);
  }
}

// --- Watchdog supervisor (v1.7.0) ---
// Hibrido: a wdtTask vigia heartbeats de progresso (volatile,
// sem mutex, sem heap) de setup/loop/MQTT/display e e a unica
// inscrita no TWDT do core (se ela travar, o TWDT reinicia).
// A ledTask nao e monitorada: LED travado nao mata a estacao.
// Display travado reinicia de proposito (I2C preso e falha
// real). Simulacao host dos prazos: testes/sim_watchdog.cpp.
enum WdtCause : int {
  WDT_NONE = 0, WDT_SETUP, WDT_LOOP, WDT_MQTT, WDT_MQTT_CONNECT,
  WDT_DISPLAY, WDT_OTA_PRE, WDT_OTA_STALL, WDT_OTA_DEADLINE,
  WDT_OTA_FINALIZE, WDT_MQTT_START, WDT_DISPLAY_START,
  WDT_MPU, WDT_MPU_START
};
enum LoopPhase { LOOP_NORMAL = 0, LOOP_OTA_PRE, LOOP_OTA_DOWNLOAD, LOOP_OTA_FINALIZE };
enum MqttPhase { MQTT_NORMAL = 0, MQTT_CONNECTING };

static const char *wdtCauseText(int cause) {
  switch (cause) {
    case WDT_SETUP: return "setup";
    case WDT_LOOP: return "loop";
    case WDT_MQTT: return "mqtt";
    case WDT_MQTT_CONNECT: return "mqtt_connect";
    case WDT_DISPLAY: return "display";
    case WDT_OTA_PRE: return "ota_pre";
    case WDT_OTA_STALL: return "ota_stall";
    case WDT_OTA_DEADLINE: return "ota_deadline";
    case WDT_OTA_FINALIZE: return "ota_finalize";
    case WDT_MQTT_START: return "mqtt_start";
    case WDT_DISPLAY_START: return "display_start";
    case WDT_MPU: return "mpu";
    case WDT_MPU_START: return "mpu_start";
    default: return "none";
  }
}

// Registro em RTC: sobrevive ao restart do watchdog, zera no
// power-on. magic+checksum protegem contra lixo de boot frio.
struct WdtRtc {
  uint32_t magic;
  uint32_t bootCount;
  uint32_t totalRestarts;       // desde o power-on
  uint32_t consecutiveRestarts;
  uint32_t pendingCause;        // causa do disparo que reiniciou
  uint32_t pendingAgeS;
  uint32_t pendingUptimeS;
  uint32_t wifiAttempts;
  uint32_t mqttAttempts;
  uint32_t publishFailures;
  uint32_t checksum;
};
static const uint32_t WDT_RTC_MAGIC = 0x57445431;  // "WDT1"
static RTC_DATA_ATTR WdtRtc wdtRtc;

static uint32_t wdtRtcChecksum(const WdtRtc &r) {
  return r.magic ^ (r.bootCount * 2654435761u) ^ r.totalRestarts ^
         (r.consecutiveRestarts << 8) ^ (r.pendingCause << 16) ^
         r.pendingAgeS ^ r.pendingUptimeS ^ r.wifiAttempts ^
         r.mqttAttempts ^ r.publishFailures ^ 0xA5A5A5A5u;
}
static void wdtRtcSeal() { wdtRtc.checksum = wdtRtcChecksum(wdtRtc); }

// Estado publicado (RAM): causa so vale se foi o boot
// imediatamente anterior que o watchdog reiniciou.
static volatile bool wdtArmed = false;
static volatile uint32_t wdtRestarts = 0;
static volatile int wdtLastCause = WDT_NONE;
static volatile uint32_t wdtLastAgeS = 0;
static volatile bool wdtDegraded = false;

// Heartbeats: quem bate e o dono; quem le e a wdtTask.
static volatile uint32_t wdtSetupBeatMs = 0;
static volatile bool wdtSetupDone = false;
static volatile uint32_t wdtSetupDoneMs = 0;
static volatile int wdtLoopPhase = LOOP_NORMAL;
static volatile uint32_t wdtLoopBeatMs = 0;
static volatile uint32_t wdtOtaStartMs = 0;
static volatile int wdtMqttPhase = MQTT_NORMAL;
static volatile uint32_t wdtMqttBeatMs = 0;
static volatile bool wdtMqttSeen = false;
static volatile uint32_t wdtDisplayBeatMs = 0;
static volatile bool wdtDisplaySeen = false;
static volatile uint32_t wdtMpuBeatMs = 0;
static volatile bool wdtMpuSeen = false;

static void wdtBeatSetup() { wdtSetupBeatMs = millis(); }
static void wdtBeatLoop() { wdtLoopBeatMs = millis(); }
static void wdtBeatMqtt() {
  wdtMqttBeatMs = millis();
  wdtMqttSeen = true;
}
static void wdtBeatDisplay() {
  wdtDisplayBeatMs = millis();
  wdtDisplaySeen = true;
}
static void wdtBeatMpu() {
  wdtMpuBeatMs = millis();
  wdtMpuSeen = true;
}
// Helper da displayTask: bate em todos os caminhos, inclusive
// nos continues (display off, sem OLED, splash de boot).
static void displayDelayBeat(uint32_t ms) {
  wdtBeatDisplay();
  vTaskDelay(pdMS_TO_TICKS(ms));
}

struct WdtSnapshot {
  uint32_t nowMs;
  bool setupDone;
  uint32_t setupBeatMs;
  uint32_t setupDoneMs;
  int loopPhase;
  uint32_t loopBeatMs;
  uint32_t otaStartMs;
  int mqttPhase;
  uint32_t mqttBeatMs;
  bool mqttSeen;
  uint32_t displayBeatMs;
  bool displaySeen;
  uint32_t mpuBeatMs;
  bool mpuSeen;
  bool degraded;
};

static uint32_t wdtAgeMs(uint32_t nowMs, uint32_t beatMs) {
  return (uint32_t)(int32_t)(nowMs - beatMs);
}

// Funcao pura dos prazos (espelhada em testes/sim_watchdog.cpp).
static WdtCause wdtEvaluate(const WdtSnapshot &s, uint32_t *ageMsOut) {
  const uint32_t mult = s.degraded ? 4u : 1u;  // so prazos nao-OTA
  if (!s.setupDone) {
    uint32_t age = wdtAgeMs(s.nowMs, s.setupBeatMs);
    if (age > WDT_SETUP_DEADLINE_MS * mult) {
      if (ageMsOut) *ageMsOut = age;
      return WDT_SETUP;
    }
    return WDT_NONE;
  }
  if (s.loopPhase == LOOP_OTA_PRE) {
    uint32_t age = wdtAgeMs(s.nowMs, s.otaStartMs);
    if (age > WDT_OTA_ABSOLUTE_MS) {
      if (ageMsOut) *ageMsOut = age;
      return WDT_OTA_PRE;
    }
  } else if (s.loopPhase == LOOP_OTA_DOWNLOAD) {
    uint32_t total = wdtAgeMs(s.nowMs, s.otaStartMs);
    if (total > WDT_OTA_ABSOLUTE_MS) {
      if (ageMsOut) *ageMsOut = total;
      return WDT_OTA_DEADLINE;
    }
    uint32_t age = wdtAgeMs(s.nowMs, s.loopBeatMs);
    if (age > WDT_OTA_STALL_MS) {
      if (ageMsOut) *ageMsOut = age;
      return WDT_OTA_STALL;
    }
  } else if (s.loopPhase == LOOP_OTA_FINALIZE) {
    uint32_t age = wdtAgeMs(s.nowMs, s.loopBeatMs);
    if (age > WDT_OTA_FINALIZE_MS) {
      if (ageMsOut) *ageMsOut = age;
      return WDT_OTA_FINALIZE;
    }
  } else {
    uint32_t age = wdtAgeMs(s.nowMs, s.loopBeatMs);
    if (age > WDT_LOOP_DEADLINE_MS * mult) {
      if (ageMsOut) *ageMsOut = age;
      return WDT_LOOP;
    }
  }
  if (!s.mqttSeen) {
    uint32_t age = wdtAgeMs(s.nowMs, s.setupDoneMs);
    if (age > WDT_START_DEADLINE_MS * mult) {
      if (ageMsOut) *ageMsOut = age;
      return WDT_MQTT_START;
    }
  } else {
    uint32_t limit = (s.mqttPhase == MQTT_CONNECTING
                          ? WDT_MQTT_CONNECT_DEADLINE_MS
                          : WDT_MQTT_DEADLINE_MS) * mult;
    uint32_t age = wdtAgeMs(s.nowMs, s.mqttBeatMs);
    if (age > limit) {
      if (ageMsOut) *ageMsOut = age;
      return s.mqttPhase == MQTT_CONNECTING ? WDT_MQTT_CONNECT : WDT_MQTT;
    }
  }
  if (!s.displaySeen) {
    uint32_t age = wdtAgeMs(s.nowMs, s.setupDoneMs);
    if (age > WDT_START_DEADLINE_MS * mult) {
      if (ageMsOut) *ageMsOut = age;
      return WDT_DISPLAY_START;
    }
  } else {
    uint32_t age = wdtAgeMs(s.nowMs, s.displayBeatMs);
    if (age > WDT_DISPLAY_DEADLINE_MS * mult) {
      if (ageMsOut) *ageMsOut = age;
      return WDT_DISPLAY;
    }
  }
  if (!s.mpuSeen) {
    uint32_t age = wdtAgeMs(s.nowMs, s.setupDoneMs);
    if (age > WDT_START_DEADLINE_MS * mult) {
      if (ageMsOut) *ageMsOut = age;
      return WDT_MPU_START;
    }
  } else {
    uint32_t age = wdtAgeMs(s.nowMs, s.mpuBeatMs);
    if (age > WDT_MPU_DEADLINE_MS * mult) {
      if (ageMsOut) *ageMsOut = age;
      return WDT_MPU;
    }
  }
  return WDT_NONE;
}

// Chamado uma vez no setup, antes de criar a wdtTask.
static void wdtInit() {
  bool valid = wdtRtc.magic == WDT_RTC_MAGIC &&
               wdtRtc.checksum == wdtRtcChecksum(wdtRtc);
  if (!valid || esp_reset_reason() == ESP_RST_POWERON) {
    memset(&wdtRtc, 0, sizeof(wdtRtc));
    wdtRtc.magic = WDT_RTC_MAGIC;
  }
  wdtRtc.bootCount++;
  wdtRestarts = wdtRtc.totalRestarts;
  wdtDegraded = wdtRtc.consecutiveRestarts >= WDT_DEGRADED_AFTER;
  if (wdtRtc.pendingCause != WDT_NONE) {
    wdtLastCause = (int)wdtRtc.pendingCause;
    wdtLastAgeS = wdtRtc.pendingAgeS;
    Serial.printf("[WDT] boot apos restart do watchdog: causa=%s idade=%lu s "
                  "uptime anterior=%lu s restarts=%lu consecutivos=%lu%s\n",
                  wdtCauseText(wdtLastCause), (unsigned long)wdtLastAgeS,
                  (unsigned long)wdtRtc.pendingUptimeS,
                  (unsigned long)wdtRtc.totalRestarts,
                  (unsigned long)wdtRtc.consecutiveRestarts,
                  wdtDegraded ? " (degradado: prazos nao-OTA x4)" : "");
  }
  // Causa consumida: se este boot morrer por outro motivo, o
  // proximo nao herda uma causa velha.
  wdtRtc.pendingCause = WDT_NONE;
  wdtRtc.pendingAgeS = 0;
  wdtRtc.pendingUptimeS = 0;
  wdtRtcSeal();
  wdtSetupBeatMs = millis();
  wdtLoopBeatMs = millis();
}

static void wdtFire(WdtCause cause, uint32_t ageMs) {
  wdtRtc.totalRestarts++;
  wdtRtc.consecutiveRestarts++;
  wdtRtc.pendingCause = (uint32_t)cause;
  wdtRtc.pendingAgeS = ageMs / 1000;
  wdtRtc.pendingUptimeS = millis() / 1000;
  wdtRtc.wifiAttempts = wifiAttempts;
  wdtRtc.mqttAttempts = mqttAttempts;
  wdtRtc.publishFailures = publishFailures;
  wdtRtcSeal();
  // Uma linha, sem mutex e sem publicar offline: o Last Will
  // cobre a queda; aqui o importante e sair do travamento.
  Serial.printf("[WDT] DISPARO causa=%s idade=%lu s uptime=%lu s "
                "restarts=%lu consecutivos=%lu; reiniciando\n",
                wdtCauseText((int)cause), (unsigned long)(ageMs / 1000),
                (unsigned long)(millis() / 1000),
                (unsigned long)wdtRtc.totalRestarts,
                (unsigned long)wdtRtc.consecutiveRestarts);
  Serial.flush();
  vTaskDelay(pdMS_TO_TICKS(100));
  ESP.restart();
}

static void wdtTask(void *parameter) {
  (void)parameter;
#ifdef HAVE_ESP_TASK_WDT
  // So ela se inscreve no TWDT do core; nao reconfigura nada.
  wdtArmed = (esp_task_wdt_add(nullptr) == ESP_OK);
  if (!wdtArmed) {
    Serial.println("[WDT] esp_task_wdt_add falhou: supervisor sem TWDT, health degradado");
  }
#else
  wdtArmed = false;
  Serial.println("[WDT] esp_task_wdt.h ausente neste core: health degradado");
#endif
  bool stableCounted = false;
  for (;;) {
#ifdef HAVE_ESP_TASK_WDT
    if (wdtArmed) esp_task_wdt_reset();
#endif
    uint32_t now = millis();
    if (!stableCounted && now >= WDT_STABLE_BOOT_MS) {
      stableCounted = true;
      if (wdtRtc.consecutiveRestarts > 0) {
        wdtRtc.consecutiveRestarts = 0;
        wdtRtcSeal();
        wdtDegraded = false;
        Serial.println("[WDT] boot estavel ha 15 min: restarts consecutivos zerados");
      }
    }
    WdtSnapshot snap;
    snap.nowMs = now;
    snap.setupDone = wdtSetupDone;
    snap.setupBeatMs = wdtSetupBeatMs;
    snap.setupDoneMs = wdtSetupDoneMs;
    snap.loopPhase = wdtLoopPhase;
    snap.loopBeatMs = wdtLoopBeatMs;
    snap.otaStartMs = wdtOtaStartMs;
    snap.mqttPhase = wdtMqttPhase;
    snap.mqttBeatMs = wdtMqttBeatMs;
    snap.mqttSeen = wdtMqttSeen;
    snap.displayBeatMs = wdtDisplayBeatMs;
    snap.displaySeen = wdtDisplaySeen;
    snap.mpuBeatMs = wdtMpuBeatMs;
    snap.mpuSeen = wdtMpuSeen;
    snap.degraded = wdtDegraded;
    uint32_t ageMs = 0;
    WdtCause cause = wdtEvaluate(snap, &ageMs);
    if (cause != WDT_NONE) wdtFire(cause, ageMs);
    vTaskDelay(pdMS_TO_TICKS(500));
  }
}

static void ledSet(uint8_t r, uint8_t g, uint8_t b) {
#ifdef RGB_BUILTIN
  neopixelWrite(RGB_BUILTIN, r, g, b);
#else
  (void)r; (void)g; (void)b;
#endif
}

static void ledFlashBlue() {
  blueFlashRequests++;
}

static void ledTask(void *parameter) {
  (void)parameter;
  bool wasConnected = false;
  uint32_t seenBlueFlashes = 0;

  for (;;) {
    if (otaState == 1) {
      // Roxo piscando: atualizacao OTA em andamento.
      seenBlueFlashes = blueFlashRequests;
      ledSet(26, 0, 26);
      vTaskDelay(pdMS_TO_TICKS(250));
      ledSet(0, 0, 0);
      vTaskDelay(pdMS_TO_TICKS(250));
      continue;
    }

    bool connected = (WiFi.status() == WL_CONNECTED);

    if (!connected) {
      wasConnected = false;
      seenBlueFlashes = blueFlashRequests;  // descarta flash pendente sem Wi-Fi
      ledSet(26, 0, 0);
      vTaskDelay(pdMS_TO_TICKS(500));
      ledSet(0, 0, 0);
      vTaskDelay(pdMS_TO_TICKS(500));
      continue;
    }

    if (!wasConnected) {
      wasConnected = true;
      seenBlueFlashes = blueFlashRequests;
      for (int i = 0; i < 2; i++) {
        ledSet(0, 26, 0);
        vTaskDelay(pdMS_TO_TICKS(150));
        ledSet(0, 0, 0);
        vTaskDelay(pdMS_TO_TICKS(150));
      }
      continue;
    }

    if (seenBlueFlashes != blueFlashRequests) {
      seenBlueFlashes = blueFlashRequests;
      if (nightActive) continue;  // noturno: sem flash azul
      ledSet(0, 0, 26);
      vTaskDelay(pdMS_TO_TICKS(120));
      ledSet(0, 0, 0);
      continue;
    }

    vTaskDelay(pdMS_TO_TICKS(50));
  }
}

static const char* resetReasonText() {
  switch (esp_reset_reason()) {
    case ESP_RST_POWERON: return "poweron";
    case ESP_RST_SW: return "software";
    case ESP_RST_PANIC: return "panic";
    case ESP_RST_INT_WDT: return "int_wdt";
    case ESP_RST_TASK_WDT: return "task_wdt";
    case ESP_RST_WDT: return "wdt";
    case ESP_RST_BROWNOUT: return "brownout";
    case ESP_RST_DEEPSLEEP: return "deepsleep";
    case ESP_RST_EXT: return "external";
    default: return "unknown";
  }
}

static WiFiClientSecure tlsClient;
static PubSubClient mqtt(tlsClient);
static char cmdTopic[96];
static char stateTopic[96];
static char availabilityTopic[96];
static char clientId[48];

// Credenciais em tempo de execucao (v1.4.0): preenchidas uma
// unica vez na boot por loadCredentials(), a partir da NVS ou
// do secrets.h compilado. Buffers estaticos de vida longa: o
// PubSubClient guarda o ponteiro do host (setServer nao copia),
// entao nada aqui pode ser temporario. Valores nunca sao
// logados nem publicados; so a fonte ("secrets_source").
static char credWifiSsid[33] = "";
static char credWifiPassword[256] = "";
static char credMqttHost[256] = "";
static uint16_t credMqttPort = 8883;
static char credMqttUsername[256] = "";
static char credMqttPassword[256] = "";
static char credTopicPrefix[64] = "esp32-clima";
static const char *secretsSource = "none";  // nvs|secrets_h|none

// Placeholder/dummy nunca e segredo: vazio, marcador TROQUE,
// valores do secrets.example.h antigo ou build marcado
// SECRETS_ARE_DUMMY nao gravam na NVS nem sao usados.
static bool isPlaceholderValue(const char *value) {
  if (!value || value[0] == '\0') return true;
  if (strncmp(value, "TROQUE", 6) == 0) return true;
  if (strcmp(value, "NOME_DA_SUA_REDE") == 0) return true;
  if (strcmp(value, "SENHA_DA_SUA_REDE") == 0) return true;
  if (strcmp(value, "USUARIO_DA_PLACA_CLIMA") == 0) return true;
  if (strcmp(value, "SENHA_DA_PLACA_CLIMA") == 0) return true;
  return false;
}

// O secrets.h compilado so conta como real se o conjunto
// inteiro estiver preenchido de verdade e couber nos buffers
// (nunca gravar nem usar valor truncado em silencio).
static bool compiledSecretsReal() {
#ifdef SECRETS_ARE_DUMMY
  return false;
#else
  if (isPlaceholderValue(WIFI_SSID) ||
      isPlaceholderValue(WIFI_PASSWORD) ||
      isPlaceholderValue(MQTT_HOST) ||
      isPlaceholderValue(MQTT_USERNAME) ||
      isPlaceholderValue(MQTT_PASSWORD)) return false;
  if (MQTT_PORT <= 0 || MQTT_PORT > 65535) return false;
  if (strlen(WIFI_SSID) >= sizeof(credWifiSsid) ||
      strlen(WIFI_PASSWORD) >= sizeof(credWifiPassword) ||
      strlen(MQTT_HOST) >= sizeof(credMqttHost) ||
      strlen(MQTT_USERNAME) >= sizeof(credMqttUsername) ||
      strlen(MQTT_PASSWORD) >= sizeof(credMqttPassword) ||
      strlen(MQTT_TOPIC_PREFIX) >= sizeof(credTopicPrefix)) {
    Serial.println("[SEGREDOS] valor do secrets.h longo demais; nao migrado nem usado");
    return false;
  }
  return true;
#endif
}

static void useCompiledSecrets() {
  snprintf(credWifiSsid, sizeof(credWifiSsid), "%s", WIFI_SSID);
  snprintf(credWifiPassword, sizeof(credWifiPassword), "%s", WIFI_PASSWORD);
  snprintf(credMqttHost, sizeof(credMqttHost), "%s", MQTT_HOST);
  credMqttPort = (uint16_t)MQTT_PORT;
  snprintf(credMqttUsername, sizeof(credMqttUsername), "%s", MQTT_USERNAME);
  snprintf(credMqttPassword, sizeof(credMqttPassword), "%s", MQTT_PASSWORD);
  if (MQTT_TOPIC_PREFIX[0] != '\0') {
    snprintf(credTopicPrefix, sizeof(credTopicPrefix), "%s", MQTT_TOPIC_PREFIX);
  }
}

// Le a NVS; so aceita conjunto completo com marcador de
// provisionado (gravado por ultimo na migracao, para uma queda
// de energia no meio nao deixar meio segredo valendo).
static bool loadFromNvs() {
  Preferences prefs;
  if (!prefs.begin("clima", true)) return false;  // somente leitura
  bool ok = prefs.getBool("provisioned", false);
  char ssid[sizeof(credWifiSsid)] = "";
  char wifiPass[sizeof(credWifiPassword)] = "";
  char host[sizeof(credMqttHost)] = "";
  char user[sizeof(credMqttUsername)] = "";
  char mqttPass[sizeof(credMqttPassword)] = "";
  char prefix[sizeof(credTopicPrefix)] = "";
  uint16_t port = 0;
  if (ok) {
    ok = prefs.getString("wifi_ssid", ssid, sizeof(ssid)) > 0 &&
         prefs.getString("wifi_pass", wifiPass, sizeof(wifiPass)) > 0 &&
         prefs.getString("mqtt_host", host, sizeof(host)) > 0 &&
         prefs.getString("mqtt_user", user, sizeof(user)) > 0 &&
         prefs.getString("mqtt_pass", mqttPass, sizeof(mqttPass)) > 0;
    port = prefs.getUShort("mqtt_port", 0);
    prefs.getString("topic_prefix", prefix, sizeof(prefix));
    ok = ok && port != 0 &&
         !isPlaceholderValue(ssid) && !isPlaceholderValue(wifiPass) &&
         !isPlaceholderValue(host) && !isPlaceholderValue(user) &&
         !isPlaceholderValue(mqttPass);
  }
  prefs.end();
  if (!ok) return false;
  snprintf(credWifiSsid, sizeof(credWifiSsid), "%s", ssid);
  snprintf(credWifiPassword, sizeof(credWifiPassword), "%s", wifiPass);
  snprintf(credMqttHost, sizeof(credMqttHost), "%s", host);
  credMqttPort = port;
  snprintf(credMqttUsername, sizeof(credMqttUsername), "%s", user);
  snprintf(credMqttPassword, sizeof(credMqttPassword), "%s", mqttPass);
  if (prefix[0] != '\0') {
    snprintf(credTopicPrefix, sizeof(credTopicPrefix), "%s", prefix);
  }
  return true;
}

// Grava o conjunto compilado na NVS, marcador por ultimo.
// So chamado com segredo real confirmado e NVS vazia/invalida.
static bool migrateCompiledToNvs() {
  Preferences prefs;
  if (!prefs.begin("clima", false)) return false;
  bool ok = true;
  ok = ok && prefs.putString("wifi_ssid", WIFI_SSID) > 0;
  ok = ok && prefs.putString("wifi_pass", WIFI_PASSWORD) > 0;
  ok = ok && prefs.putString("mqtt_host", MQTT_HOST) > 0;
  ok = ok && prefs.putUShort("mqtt_port", (uint16_t)MQTT_PORT) > 0;
  ok = ok && prefs.putString("mqtt_user", MQTT_USERNAME) > 0;
  ok = ok && prefs.putString("mqtt_pass", MQTT_PASSWORD) > 0;
  ok = ok && prefs.putString("topic_prefix", MQTT_TOPIC_PREFIX) > 0;
  ok = ok && prefs.putBool("provisioned", true) > 0;
  prefs.end();
  return ok;
}

// Ordem de precedencia, sem excecao: NVS valida vence sempre
// (binario generico nao apaga segredo bom); NVS vazia +
// secrets.h real migra e usa; NVS vazia + dummy = sem
// credenciais, estacao offline mas honesta no Serial/display.
static void loadCredentials() {
  if (loadFromNvs()) {
    secretsSource = "nvs";
    Serial.println("[SEGREDOS] credenciais da NVS (namespace clima)");
    return;
  }
  if (compiledSecretsReal()) {
    useCompiledSecrets();
    secretsSource = "secrets_h";
    if (migrateCompiledToNvs()) {
      Serial.println("[SEGREDOS] secrets.h migrado para a NVS; proximas boots usam a NVS");
    } else {
      Serial.println("[SEGREDOS] FALHA ao gravar na NVS; usando secrets.h so nesta boot");
    }
    return;
  }
  secretsSource = "none";
  Serial.println("[SEGREDOS] SEM credenciais: NVS vazia e build generico/dummy.");
  Serial.println("[SEGREDOS] Grave via USB um build com secrets.h real para provisionar.");
}

// Reset fisico: segurar BOOT (GPIO0) por 10 s com a placa
// ligada limpa so o namespace "clima" e reinicia. Acesso
// fisico e a autorizacao; nao existe comando MQTT para isso.
// Chamado no loop() (durante OTA o loop esta ocupado e o
// reset nao dispara no meio de uma atualizacao).
static void serviceBootButtonReset() {
  static uint32_t lowSinceMs = 0;
  static uint32_t lastLogMs = 0;
  if (digitalRead(0) != LOW) {
    lowSinceMs = 0;
    return;
  }
  uint32_t now = millis();
  if (lowSinceMs == 0) {
    lowSinceMs = now;
    lastLogMs = 0;
  }
  if (now - lastLogMs >= 1000) {
    lastLogMs = now;
    uint32_t heldMs = now - lowSinceMs;
    Serial.printf("[SEGREDOS] BOOT segurado: solte para cancelar, %lu s para limpar a NVS\n",
                  (unsigned long)((heldMs >= 10000 ? 0 : 10000 - heldMs) / 1000));
  }
  if (now - lowSinceMs < 10000) return;
  Serial.println("[SEGREDOS] limpando credenciais da NVS e reiniciando");
  Preferences prefs;
  if (prefs.begin("clima", false)) {
    prefs.clear();
    prefs.end();
  }
  delay(500);
  ESP.restart();
}

static bool validReading(const Reading &r) {
  return r.sensorOk && isfinite(r.temperatureC) &&
         isfinite(r.humidityPct) && isfinite(r.pressureHpa) &&
         r.temperatureC >= -40.0f && r.temperatureC <= 85.0f &&
         r.humidityPct >= 0.0f && r.humidityPct <= 100.0f &&
         r.pressureHpa > 300.0f && r.pressureHpa < 1200.0f;
}

// Chamado com i2cMutex tomado. Nao escreve em `latest`: quem
// chama grava o resultado sob readingMutex, o unico dono da
// estrutura (sem leitura rasgada entre tarefas).
static bool beginSensorLocked(uint8_t *addressOut) {
  Wire.begin(BME280_SDA_PIN, BME280_SCL_PIN);
  const uint8_t addresses[] = {0x76, 0x77};
  for (uint8_t address : addresses) {
    if (bme.begin(address, &Wire)) {
      *addressOut = address;
      bme.setSampling(
        Adafruit_BME280::MODE_NORMAL,
        Adafruit_BME280::SAMPLING_X2,   // temperatura
        Adafruit_BME280::SAMPLING_X16,  // pressao
        Adafruit_BME280::SAMPLING_X1,   // umidade
        Adafruit_BME280::FILTER_X16,
        Adafruit_BME280::STANDBY_MS_500
      );
      Serial.printf("[BME280] encontrado em I2C 0x%02X (SDA=%d SCL=%d)\n",
                    address, BME280_SDA_PIN, BME280_SCL_PIN);
      return true;
    }
  }
  Serial.println("[BME280] NAO encontrado em 0x76/0x77; confira fios, 3V3 e pinos");
  return false;
}

static void storeSensorPresence(bool ok, uint8_t address) {
  if (xSemaphoreTake(readingMutex, pdMS_TO_TICKS(100)) == pdTRUE) {
    latest.sensorOk = ok;
    if (ok) latest.i2cAddress = address;
    xSemaphoreGive(readingMutex);
  }
}

static bool beginSensor() {
  uint8_t address = 0;
  if (xSemaphoreTake(i2cMutex, pdMS_TO_TICKS(500)) != pdTRUE) return false;
  bool ok = beginSensorLocked(&address);
  xSemaphoreGive(i2cMutex);
  storeSensorPresence(ok, address);
  return ok;
}

static void readSensor() {
  Reading r;
  // LDR e independente do BME280: le sempre, mesmo com o
  // sensor de clima falhando, para o estado nao perder a luz.
  int lightRawNow = readLightRaw();
  evaluateNight(lightPercent(lightRawNow), lightCalibratedNow());
  if (xSemaphoreTake(readingMutex, pdMS_TO_TICKS(100)) == pdTRUE) {
    r = latest;
    xSemaphoreGive(readingMutex);
  }

  if (xSemaphoreTake(i2cMutex, pdMS_TO_TICKS(500)) != pdTRUE) return;
  if (!r.sensorOk) {
    uint8_t address = 0;
    if (!beginSensorLocked(&address)) {
      xSemaphoreGive(i2cMutex);
      if (xSemaphoreTake(readingMutex, pdMS_TO_TICKS(100)) == pdTRUE) {
        latest.sensorOk = false;
        latest.lightRaw = lightRawNow;
        latest.lightPct = lightPercent(lightRawNow);
        latest.lightCalibrated = lightCalibratedNow();
        latest.sequence++;
        xSemaphoreGive(readingMutex);
      }
      return;
    }
    r.i2cAddress = address;
    r.sensorOk = true;
  }
  r.temperatureC = bme.readTemperature();
  r.humidityPct = bme.readHumidity();
  r.pressureHpa = bme.readPressure() / 100.0f;
  r.altitudeM = bme.readAltitude(SEA_LEVEL_PRESSURE_HPA);
  xSemaphoreGive(i2cMutex);
  r.lightRaw = lightRawNow;
  r.lightPct = lightPercent(lightRawNow);
  r.lightCalibrated = lightCalibratedNow();
  r.epoch = timeValid() ? time(nullptr) : 0;
  r.sensorOk = validReading(r);
  if (r.sensorOk) r.readAtMs = millis();

  if (xSemaphoreTake(readingMutex, pdMS_TO_TICKS(100)) == pdTRUE) {
    r.sequence = latest.sequence + 1;
    latest = r;
    xSemaphoreGive(readingMutex);
  }

  if (r.sensorOk) {
    Serial.printf("[BME280] %.2f C | %.1f %%UR | %.2f hPa | alt %.1f m | luz %.1f%% (raw %d%s)\n",
                  r.temperatureC, r.humidityPct, r.pressureHpa, r.altitudeM,
                  r.lightPct, r.lightRaw, r.lightCalibrated ? "" : ", sem calibracao");
  } else {
    sensorErrors++;
    Serial.println("[BME280] leitura invalida");
  }
}

static bool timeValid() { return time(nullptr) > 1700000000; }

// --- Backoff de reconexao (v1.7.0) ---
// Estado com dono unico (tarefa MQTT), sem mutex: esperas por
// timestamp dentro do ciclo de 50 ms, nunca delay longo.
// Comparacoes com (int32_t) para o wrap do millis.
// Simulacao host: testes/sim_backoff.cpp.
struct Backoff {
  uint32_t failures = 0;       // falhas consecutivas na escada
  uint32_t nextAttemptMs = 0;  // proxima tentativa permitida
  uint32_t upSinceMs = 0;      // quando conectou (estabilidade)
  bool up = false;
};
static Backoff wifiBackoff;
static Backoff mqttBackoff;
static Backoff publishBackoff;
static uint32_t wifiDownSinceMs = 0;
static uint32_t wifiAttemptsInOutage = 0;
static uint32_t mqttDownSinceMs = 0;
static uint32_t mqttAttemptsInOutage = 0;
static bool mqttWasConnected = false;

// Espera com jitter de +-20% (jitterPermille 800..1200) e clamp.
static uint32_t backoffWaitMs(uint32_t baseMs, uint32_t jitterPermille,
                              uint32_t minMs, uint32_t maxMs) {
  uint32_t wait = (uint32_t)((uint64_t)baseMs * jitterPermille / 1000u);
  if (wait < minMs) wait = minMs;
  if (wait > maxMs) wait = maxMs;
  return wait;
}
static uint32_t backoffBaseMs(const uint32_t *table, int count,
                              uint32_t failures) {
  int idx = (int)failures - 1;
  if (idx < 0) idx = 0;
  if (idx >= count) idx = count - 1;
  return table[idx];
}
static bool backoffDue(uint32_t nowMs, uint32_t nextAttemptMs) {
  return (int32_t)(nowMs - nextAttemptMs) >= 0;
}
static uint32_t backoffJitterPermille() {
  return 800u + (esp_random() % 401u);
}
// Agenda a proxima tentativa a partir de fromMs; retorna a espera.
static uint32_t backoffSchedule(Backoff &b, const uint32_t *table, int count,
                                uint32_t fromMs, uint32_t minMs, uint32_t maxMs) {
  uint32_t wait = backoffWaitMs(backoffBaseMs(table, count, b.failures),
                                backoffJitterPermille(), minMs, maxMs);
  b.nextAttemptMs = fromMs + wait;
  return wait;
}
// Sucesso so zera a escada apos BACKOFF_STABLE_MS conectado;
// chamado todo ciclo enquanto conectado.
static void backoffTickStable(Backoff &b, uint32_t nowMs) {
  if (b.up && b.failures > 0 &&
      (int32_t)(nowMs - b.upSinceMs) >= (int32_t)BACKOFF_STABLE_MS) {
    b.failures = 0;
  }
}

// Wi-Fi e NTP nao bloqueantes: a tarefa MQTT nunca fica presa
// esperando conexao ou relogio; ela apenas dispara as tentativas
// (com backoff) e segue o ciclo.
static void serviceTime(bool forceNtp) {
  static bool configIssued = false;
  static uint32_t lastConfigMs = 0;
  if (WiFi.status() != WL_CONNECTED) return;
  uint32_t now = millis();
  // Primeira vez, relogio invalido (tenta a cada 60 s), pedido
  // forcado com relogio invalido (Wi-Fi voltou apos queda longa)
  // ou re-sincronizacao periodica a cada 6 h. configTime so
  // dispara o SNTP; nao bloqueia nem derruba o MQTT conectado.
  bool due = !configIssued ||
             (forceNtp && !timeValid()) ||
             (!timeValid() && now - lastConfigMs >= 60000) ||
             (now - lastConfigMs >= 6UL * 60UL * 60UL * 1000UL);
  if (!due) return;
  // Epoch e UTC; o painel converte o fuso. Sem offset fixo gravado.
  configTime(0, 0, "pool.ntp.org", "time.nist.gov");
  configIssued = true;
  lastConfigMs = now;
  Serial.println("[NTP] sincronizacao solicitada (nao bloqueante)");
}

static void serviceWifi() {
  static uint32_t lastNoCredLogMs = 0;
  static uint32_t lastAttemptLogMs = 0;
  static bool attemptLogIssued = false;
  uint32_t now = millis();
  if (WiFi.status() == WL_CONNECTED) {
    if (!wifiWasConnected) {
      wifiWasConnected = true;
      wifiBackoff.up = true;
      wifiBackoff.upSinceMs = now;
      if (wifiEverConnected) wifiReconnects++;
      wifiEverConnected = true;
      uint32_t downMs = now - wifiDownSinceMs;
      Serial.printf("[WiFi] conectado, IP %s, RSSI %d dBm (apos %lu s, %lu tentativas)\n",
                    WiFi.localIP().toString().c_str(), WiFi.RSSI(),
                    (unsigned long)(downMs / 1000),
                    (unsigned long)wifiAttemptsInOutage);
      wifiAttemptsInOutage = 0;
      attemptLogIssued = false;
      if (downMs >= 30000) {
        // Queda longa: MQTT tenta na hora (agenda zerada) e o
        // NTP e forcado se o relogio estiver invalido.
        mqttBackoff.failures = 0;
        mqttBackoff.nextAttemptMs = now;
        if (!timeValid()) serviceTime(true);
      }
    }
    backoffTickStable(wifiBackoff, now);
    return;
  }
  if (wifiWasConnected) {
    // Transicao conectado -> fora: flap curto continua a escada;
    // queda apos estabilidade zera (proxima tentativa imediata
    // quando a agenda permitir -- aqui, na hora).
    wifiWasConnected = false;
    bool stable = wifiBackoff.up &&
                  (int32_t)(now - wifiBackoff.upSinceMs) >= (int32_t)BACKOFF_STABLE_MS;
    wifiBackoff.up = false;
    wifiDownSinceMs = now;
    wifiAttemptsInOutage = 0;
    if (stable) {
      wifiBackoff.failures = 0;
      wifiBackoff.nextAttemptMs = now;
    }
    Serial.println("[WiFi] desconectou");
  }
  if (credWifiSsid[0] == '\0') {
    // Sem credenciais (secrets_source=none): nao tenta conectar
    // em rede vazia; avisa no Serial a cada 30 s e segue medindo.
    // Pre-requisito ausente nao e falha: nao conta nem agenda.
    if (now - lastNoCredLogMs >= 30000) {
      lastNoCredLogMs = now;
      Serial.println("[WiFi] sem credenciais (secrets_source=none); aguardando provisionamento via USB");
    }
    return;
  }
  if (!backoffDue(now, wifiBackoff.nextAttemptMs)) return;
  // Tentativa: espera medida do INICIO (associacao/DHCP lentos
  // nao sao reiniciados por um WiFi.begin repetido cedo demais).
  wifiAttempts = wifiAttempts + 1;
  wifiAttemptsInOutage++;
  wifiBackoff.failures++;
  uint32_t wait = backoffSchedule(wifiBackoff, WIFI_BACKOFF_MS, 3, now, 12000, 30000);
  WiFi.begin(credWifiSsid, credWifiPassword);
  if (!attemptLogIssued || now - lastAttemptLogMs >= 60000) {
    attemptLogIssued = true;
    lastAttemptLogMs = now;
    Serial.printf("[WiFi] tentativa %lu (proxima em ate %lu s se nao conectar)\n",
                  (unsigned long)wifiAttemptsInOutage,
                  (unsigned long)(wait / 1000));
  }
}

// Anti-SSRF: a URL do OTA nao pode apontar para a rede local.
// Recusa localhost, *.local, literal IPv6 e IP literal em faixa
// privada/loopback/link-local/CGNAT/reservada. Nao cobre DNS
// publico resolvendo para IP privado (rebinding); risco
// residual documentado no README.
static bool otaHostAllowed(const char *url, size_t urlLen) {
  const char *host = url + 8;  // depois de https://
  size_t hostLen = 0;
  while (host + hostLen < url + urlLen) {
    char c = host[hostLen];
    if (c == '/' || c == ':' || c == '?' || c == '#') break;
    if (c == '@') return false;  // userinfo nao tem uso aqui
    hostLen++;
  }
  if (hostLen == 0 || hostLen >= 128) return false;
  if (host[0] == '[') return false;  // literal IPv6: recusado
  char name[128];
  memcpy(name, host, hostLen);
  name[hostLen] = '\0';
  for (size_t i = 0; i < hostLen; i++) {
    if (name[i] >= 'A' && name[i] <= 'Z') name[i] += 'a' - 'A';
  }
  if (strcmp(name, "localhost") == 0) return false;
  if (hostLen > 6 && strcmp(name + hostLen - 6, ".local") == 0) return false;
  // IP literal? Quatro octetos numericos (sem estourar o sscanf).
  {
    int run = 0;
    bool digitsDots = true;
    bool longRun = false;
    for (size_t i = 0; i < hostLen; i++) {
      if (name[i] >= '0' && name[i] <= '9') { if (++run > 3) longRun = true; }
      else if (name[i] == '.') run = 0;
      else digitsDots = false;
    }
    if (digitsDots && longRun) return false;  // nao e IP valido
  }
  unsigned int o[4];
  int consumed = 0;
  if (sscanf(name, "%u.%u.%u.%u%n", &o[0], &o[1], &o[2], &o[3], &consumed) == 4 &&
      consumed == (int)hostLen) {
    if (o[0] > 255 || o[1] > 255 || o[2] > 255 || o[3] > 255) return false;
    if (o[0] == 0 || o[0] == 10 || o[0] == 127) return false;
    if (o[0] == 172 && o[1] >= 16 && o[1] <= 31) return false;
    if (o[0] == 192 && o[1] == 168) return false;
    if (o[0] == 169 && o[1] == 254) return false;
    if (o[0] == 100 && o[1] >= 64 && o[1] <= 127) return false;
    if (o[0] >= 224) return false;  // multicast/reservado
  }
  return true;
}

// Callback MQTT: so valida e enfileira. Nada de download aqui;
// quem executa e o loop() (OTA) ou a tarefa MQTT (demais comandos).
static void mqttCallback(char *topic, uint8_t *payload, unsigned int length) {
  (void)topic;
  if (length == 0 || length >= 512) return;
  char text[512];
  memcpy(text, payload, length);
  text[length] = '\0';

  Command cmd{};
  cmd.type = 0;
  cmd.value = 0;
  if (strcmp(text, "status") == 0) {
    cmd.type = 1;
  } else if (strcmp(text, "display=on") == 0) {
    cmd.type = 3;
    cmd.value = 1;
  } else if (strcmp(text, "display=off") == 0) {
    cmd.type = 3;
    cmd.value = 0;
  } else if (strcmp(text, "light=cal_dark") == 0) {
    cmd.type = 5;
    cmd.value = 1;
  } else if (strcmp(text, "light=cal_light") == 0) {
    cmd.type = 5;
    cmd.value = 2;
  } else if (strcmp(text, "light=cal_reset") == 0) {
    cmd.type = 5;
    cmd.value = 0;
  } else if (strcmp(text, "night=auto") == 0) {
    cmd.type = 6;
    cmd.value = 0;
  } else if (strcmp(text, "night=on") == 0) {
    cmd.type = 6;
    cmd.value = 1;
  } else if (strcmp(text, "night=off") == 0) {
    cmd.type = 6;
    cmd.value = 2;
  } else if (strcmp(text, "motion=calibrate") == 0) {
    cmd.type = 7;
  } else if (strncmp(text, "interval=", 9) == 0) {
    char *end = nullptr;
    long value = strtol(text + 9, &end, 10);
    if (end == text + 9 || *end != '\0' || value < 5 || value > 3600) return;
    cmd.type = 2;
    cmd.value = (int)value;
  } else if (strncmp(text, "ota=", 4) == 0) {
    // Formato exato: ota=<url-https>|<sha256-hex-64>
    const char *url = text + 4;
    const char *sep = strchr(url, '|');
    const char *hash = sep ? sep + 1 : nullptr;
    size_t urlLen = sep ? (size_t)(sep - url) : 0;
    bool ok = sep != nullptr &&
              strncmp(url, "https://", 8) == 0 &&
              urlLen > 8 && urlLen < sizeof(cmd.url) &&
              strlen(hash) == 64 && otaHostAllowed(url, urlLen);
    if (ok) {
      for (size_t i = 0; i < urlLen; i++) {
        if (url[i] <= ' ' || url[i] == '"' || url[i] == '|') ok = false;
      }
      for (int i = 0; i < 64; i++) {
        char c = hash[i];
        bool hex = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') ||
                   (c >= 'A' && c <= 'F');
        if (!hex) ok = false;
      }
    }
    if (!ok) {
      Serial.println("[OTA] comando invalido ignorado (esperado ota=<url-https>|<sha256-hex-64>)");
      return;
    }
    memcpy(cmd.url, url, urlLen);
    cmd.url[urlLen] = '\0';
    for (int i = 0; i < 64; i++) {
      char c = hash[i];
      cmd.sha256[i] = (c >= 'A' && c <= 'F') ? (char)(c - 'A' + 'a') : c;
    }
    cmd.sha256[64] = '\0';
    cmd.type = 4;
  } else {
    return;
  }
  if (xQueueSend(commandQueue, &cmd, 0) != pdTRUE) {
    Serial.println("[CMD] fila cheia; comando descartado");
    if (otaState != 1) otaState = 2;
    setOtaError("fila de comandos cheia");
    forcePublish = true;
  }
}

static bool publishState() {
  Reading r;
  if (xSemaphoreTake(readingMutex, pdMS_TO_TICKS(100)) != pdTRUE) return false;
  r = latest;
  xSemaphoreGive(readingMutex);

  char otaJson[192];
  char otaErrorCopy[48] = "";
  if (otaMutex && xSemaphoreTake(otaMutex, pdMS_TO_TICKS(100)) == pdTRUE) {
    snprintf(otaErrorCopy, sizeof(otaErrorCopy), "%s", otaError);
    xSemaphoreGive(otaMutex);
  }
  if (otaState == 2 && otaErrorCopy[0] != '\0') {
    snprintf(otaJson, sizeof(otaJson), ",\"ota\":\"%s\",\"ota_error\":\"%s\"",
             otaStateText(), otaErrorCopy);
  } else if (otaState == 1 && otaProgress >= 0) {
    snprintf(otaJson, sizeof(otaJson), ",\"ota\":\"downloading\",\"ota_progress\":%d",
             otaProgress);
  } else if (otaState == 1) {
    // Sem Content-Length nao ha % honesto: publica KB baixados.
    snprintf(otaJson, sizeof(otaJson),
             ",\"ota\":\"downloading\",\"ota_downloaded_kb\":%d",
             otaDownloadedKb);
  } else {
    snprintf(otaJson, sizeof(otaJson), ",\"ota\":\"%s\"", otaStateText());
  }
  if (otaHeapMin > 0) {
    size_t used = strlen(otaJson);
    snprintf(otaJson + used, sizeof(otaJson) - used,
             ",\"ota_heap_min\":%lu", (unsigned long)otaHeapMin);
  }
  // Saude honesta: leitura velha ou OTA em curso nunca sai como
  // "healthy"; reading_age_s diz a idade real da medicao para o
  // painel nao gravar dado congelado como se fosse atual.
  uint32_t readingAgeS = r.readAtMs ? (millis() - r.readAtMs) / 1000
                                    : millis() / 1000;
  const char *health = "healthy";
  if (otaState == 1) health = "ota";
  else if (!timeValid()) health = "time_unsynced";
  else if (readingAgeS > 60) health = "stale";
  else if (!wdtArmed) health = "degraded";  // supervisor sem TWDT

  // Movimento (v1.8.0): campos sempre presentes; com
  // mpu_ok=false accel/gyro/temp/tilt sao 0 sempre (mesmo se o
  // sensor parar depois de funcionar) e motion_state e
  // "absent" -- quem le deve gated pelo mpu_ok, nao pelo numero.
  // gyro_*_dps e corrigido do bias de repouso. Contadores de
  // confirmacao: motion_baseline_count so anda ao aplicar
  // baseline nova; motion_calibrate_fail_count so ao
  // recusar/expirar calibracao pedida. Todos zeram no boot.
  MotionShared ms;
  if (xSemaphoreTake(motionMutex, pdMS_TO_TICKS(100)) == pdTRUE) {
    ms = motionShared;
    xSemaphoreGive(motionMutex);
  }
  if (!ms.ok) {  // defesa em profundidade alem do motionPublishShared
    ms.ax = ms.ay = ms.az = 0;
    ms.gx = ms.gy = ms.gz = 0;
    ms.tempC = 0;
    ms.tiltDeg = 0;
  }
  char motionJson[640];
  snprintf(motionJson, sizeof(motionJson),
           ",\"mpu_ok\":%s,\"accel_x_g\":%.3f,\"accel_y_g\":%.3f,"
           "\"accel_z_g\":%.3f,\"gyro_x_dps\":%.1f,\"gyro_y_dps\":%.1f,"
           "\"gyro_z_dps\":%.1f,\"mpu_temp_c\":%.1f,\"tilt_deg\":%.1f,"
           "\"motion_state\":\"%s\",\"motion_event\":\"%s\","
           "\"motion_event_epoch\":%lu,\"motion_events_total\":%lu,"
           "\"moved_count\":%lu,\"fall_count\":%lu,"
           "\"double_tap_count\":%lu,\"motion_baseline_ok\":%s,"
           "\"motion_baseline_count\":%lu,"
           "\"motion_calibrate_fail_count\":%lu",
           ms.ok ? "true" : "false", ms.ax, ms.ay, ms.az,
           ms.gx, ms.gy, ms.gz, ms.tempC, ms.tiltDeg,
           motionStateText(ms.state), motionEventText(ms.event),
           (unsigned long)ms.eventEpoch, (unsigned long)ms.eventsTotal,
           (unsigned long)ms.movedCount, (unsigned long)ms.fallCount,
           (unsigned long)ms.doubleTapCount,
           ms.baselineOk ? "true" : "false",
           (unsigned long)ms.baselineCount,
           (unsigned long)ms.calibrateFailCount);

  char lightJson[128];
  if (r.lightRaw >= 0) {
    snprintf(lightJson, sizeof(lightJson),
             ",\"light_raw\":%d,\"light_pct\":%.1f,\"light_calibrated\":%s",
             r.lightRaw, r.lightPct, r.lightCalibrated ? "true" : "false");
  } else {
    snprintf(lightJson, sizeof(lightJson), ",\"light_calibrated\":false");
  }

  char json[2048];  // campos do MPU-6050 + contadores (v1.8.0)
  int jsonLen = 0;
  if (validReading(r)) {
    jsonLen = snprintf(json, sizeof(json),
      "{\"sensor\":\"BME280\",\"sensor_ok\":true,\"i2c_address\":\"0x%02X\","
      "\"temperature_c\":%.2f,\"humidity_pct\":%.1f,\"pressure_hpa\":%.2f,"
      "\"altitude_m\":%.1f,\"interval_s\":%lu,\"sequence\":%lu,"
      "\"epoch\":%ld,\"rssi_dbm\":%d,\"uptime_s\":%lu,\"heap_free\":%u,\"chip_temp_c\":%.1f,\"reset_reason\":\"%s\",\"mqtt_reconnects\":%lu,\"wifi_reconnects\":%lu,\"sensor_errors\":%lu,\"wifi_channel\":%d,\"ip\":\"%s\",\"firmware\":\"%s\",\"time_valid\":%s,\"health\":\"%s\",\"reading_age_s\":%lu,\"display_on\":%s,\"night_mode\":\"%s\",\"night_active\":%s,\"secrets_source\":\"%s\",\"wifi_attempts\":%lu,\"mqtt_attempts\":%lu,\"publish_failures\":%lu,\"wdt_armed\":%s,\"wdt_restarts\":%lu,\"wdt_last_cause\":\"%s\",\"wdt_last_age_s\":%lu,\"wdt_degraded\":%s%s%s%s}",
      r.i2cAddress, r.temperatureC, r.humidityPct, r.pressureHpa,
      r.altitudeM, (unsigned long)publishIntervalS,
      (unsigned long)r.sequence, (long)r.epoch, WiFi.RSSI(),
      (unsigned long)(millis() / 1000), (unsigned)ESP.getFreeHeap(), temperatureRead(), resetReasonText(), (unsigned long)mqttReconnects, (unsigned long)wifiReconnects, (unsigned long)sensorErrors, WiFi.channel(), WiFi.localIP().toString().c_str(), FIRMWARE_VERSION, timeValid() ? "true" : "false", health, (unsigned long)readingAgeS, displayOn ? "true" : "false", nightModeText(), nightActive ? "true" : "false", secretsSource, (unsigned long)wifiAttempts, (unsigned long)mqttAttempts, (unsigned long)publishFailures, wdtArmed ? "true" : "false", (unsigned long)wdtRestarts, wdtCauseText(wdtLastCause), (unsigned long)wdtLastAgeS, wdtDegraded ? "true" : "false", motionJson, lightJson, otaJson);
  } else {
    jsonLen = snprintf(json, sizeof(json),
      "{\"sensor\":\"BME280\",\"sensor_ok\":false,"
      "\"interval_s\":%lu,\"sequence\":%lu,\"epoch\":%ld,"
      "\"rssi_dbm\":%d,\"uptime_s\":%lu,\"heap_free\":%u,\"chip_temp_c\":%.1f,\"reset_reason\":\"%s\",\"mqtt_reconnects\":%lu,\"wifi_reconnects\":%lu,\"sensor_errors\":%lu,\"wifi_channel\":%d,\"ip\":\"%s\",\"firmware\":\"%s\",\"time_valid\":%s,\"health\":\"degraded\",\"reading_age_s\":%lu,\"display_on\":%s,\"night_mode\":\"%s\",\"night_active\":%s,\"secrets_source\":\"%s\",\"wifi_attempts\":%lu,\"mqtt_attempts\":%lu,\"publish_failures\":%lu,\"wdt_armed\":%s,\"wdt_restarts\":%lu,\"wdt_last_cause\":\"%s\",\"wdt_last_age_s\":%lu,\"wdt_degraded\":%s%s%s%s}",
      (unsigned long)publishIntervalS, (unsigned long)r.sequence,
      (long)time(nullptr), WiFi.RSSI(),
      (unsigned long)(millis() / 1000), (unsigned)ESP.getFreeHeap(), temperatureRead(), resetReasonText(), (unsigned long)mqttReconnects, (unsigned long)wifiReconnects, (unsigned long)sensorErrors, WiFi.channel(), WiFi.localIP().toString().c_str(), FIRMWARE_VERSION, timeValid() ? "true" : "false", (unsigned long)readingAgeS, displayOn ? "true" : "false", nightModeText(), nightActive ? "true" : "false", secretsSource, (unsigned long)wifiAttempts, (unsigned long)mqttAttempts, (unsigned long)publishFailures, wdtArmed ? "true" : "false", (unsigned long)wdtRestarts, wdtCauseText(wdtLastCause), (unsigned long)wdtLastAgeS, wdtDegraded ? "true" : "false", motionJson, lightJson, otaJson);
  }

  if (jsonLen <= 0 || jsonLen >= (int)sizeof(json)) {
    Serial.println("[MQTT] JSON excedeu o buffer; nao publicado");
    return false;
  }
  bool ok = mqtt.publish(stateTopic, json, true);
  if (ok) ledFlashBlue();
  return ok;
}

// Pre-requisito ausente (sem Wi-Fi ou sem hora) nao e falha:
// nao agenda backoff nem conta tentativa. So Failed agenda.
enum MqttConnectResult : int { MQTT_CONN_OK, MQTT_CONN_FAILED, MQTT_CONN_NOT_READY };

static MqttConnectResult connectMqtt(int *stateOut) {
  if (mqtt.connected()) return MQTT_CONN_OK;
  if (WiFi.status() != WL_CONNECTED || !timeValid()) return MQTT_CONN_NOT_READY;

  bool ok = mqtt.connect(
    clientId, credMqttUsername, credMqttPassword,
    availabilityTopic, 1, true, "offline", true
  );
  if (stateOut) *stateOut = mqtt.state();
  if (!ok) return MQTT_CONN_FAILED;
  wdtBeatMqtt();
  // Sucesso completo = connect + subscribe + publish online,
  // nessa ordem, checando retornos. Subscribe falho deixaria a
  // placa publicando mas surda a comandos: desconecta e o
  // backoff refaz tudo. Contador so apos sucesso completo.
  if (!mqtt.subscribe(cmdTopic, 1) ||
      !mqtt.publish(availabilityTopic, "online", true)) {
    if (stateOut) *stateOut = mqtt.state();
    mqtt.disconnect();
    return MQTT_CONN_FAILED;
  }
  if (mqttEverConnected) mqttReconnects++;
  mqttEverConnected = true;
  mqttOnline = true;
  forcePublish = true;
  return MQTT_CONN_OK;
}

// Rollback tardio: o app so e marcado valido apos 5 minutos
// continuos de operacao saudavel (MQTT conectado + leitura
// valida e recente + publicacao ok). Marcar na primeira
// conexao cancelaria o rollback de um firmware que conecta
// uma vez e depois entra em crash-loop. Depende de o
// bootloader ter rollback habilitado (ver README).
static void serviceRollback(bool publishOk) {
#ifdef HAVE_ESP_OTA_OPS
  static bool appMarkedValid = false;
  static uint32_t healthySinceMs = 0;
  if (appMarkedValid) return;
  bool healthy = publishOk && mqtt.connected() && otaState != 1;
  if (healthy) {
    Reading r;
    bool copied = false;
    if (xSemaphoreTake(readingMutex, pdMS_TO_TICKS(100)) == pdTRUE) {
      r = latest;
      copied = true;
      xSemaphoreGive(readingMutex);
    }
    healthy = copied && validReading(r) && r.readAtMs &&
              (millis() - r.readAtMs) <= 60000;
  }
  if (!healthy) {
    healthySinceMs = 0;
    return;
  }
  if (healthySinceMs == 0) {
    healthySinceMs = millis();
    return;
  }
  if (millis() - healthySinceMs >= 5UL * 60UL * 1000UL) {
    appMarkedValid = true;
    esp_err_t err = esp_ota_mark_app_valid_cancel_rollback();
    Serial.printf("[OTA] 5 min saudavel: app marcado como valido: %s\n",
                  err == ESP_OK ? "ok" : esp_err_to_name(err));
  }
#else
  (void)publishOk;
#endif
}

static void mqttTask(void *parameter) {
  (void)parameter;
  uint32_t lastPublishMs = 0;

  uint32_t lastMqttFailLogMs = 0;
  uint32_t lastPublishFailLogMs = 0;
  bool publishFailLogIssued = false;

  for (;;) {
    serviceWifi();
    serviceTime(false);
    Command cmd;
    while (xQueueReceive(commandQueue, &cmd, 0) == pdTRUE) {
      if (cmd.type == 1) {
        forcePublish = true;
      } else if (cmd.type == 2) {
        publishIntervalS = (uint32_t)cmd.value;
        forcePublish = true;
        Serial.printf("[CMD] interval=%d s\n", cmd.value);
      } else if (cmd.type == 3) {
        displayOn = (cmd.value != 0);
        forcePublish = true;
        Serial.printf("[CMD] display=%s\n", displayOn ? "on" : "off");
      } else if (cmd.type == 7) {
        motionCalibrateRequest = true;  // a mpuTask executa
        Serial.println("[CMD] motion=calibrate");
      } else if (cmd.type == 6) {
        applyNightMode(cmd.value);
        forcePublish = true;
        Serial.printf("[CMD] night=%s\n", nightModeText());
      } else if (cmd.type == 5) {
        bool ok = applyLightCalibration(cmd.value);
        Serial.printf("[CMD] light cal value=%d %s\n", cmd.value,
                      ok ? "aplicado" : "recusado");
        // Forca leitura nova para o percentual publicado ja
        // sair com a calibracao nova (loop le a cada 2 s).
        forcePublish = true;
      } else if (cmd.type == 4) {
        // Transicao protegida por otaMutex: nada sobrescreve
        // URL/hash de um OTA pendente ou em download.
        bool accepted = false;
        const char *reject = nullptr;
        if (xSemaphoreTake(otaMutex, pdMS_TO_TICKS(100)) == pdTRUE) {
          uint32_t nowMs = millis();
          bool cooling = (otaAttempted &&
                          nowMs - otaLastAttemptMs < OTA_COOLDOWN_MS) ||
                         (otaLastAttemptEpoch != 0 && timeValid() &&
                          (uint32_t)time(nullptr) > otaLastAttemptEpoch &&
                          (uint32_t)time(nullptr) - otaLastAttemptEpoch <
                              OTA_COOLDOWN_MS / 1000);
          if (otaPending || otaRunning) {
            reject = "ota ja em andamento";
          } else if (cooling) {
            reject = "cooldown ota, aguarde 10 min";
          } else {
            snprintf(otaUrl, sizeof(otaUrl), "%s", cmd.url);
            snprintf(otaSha256, sizeof(otaSha256), "%s", cmd.sha256);
            otaPending = true;  // o loop() executa, fora desta tarefa
            accepted = true;
          }
          xSemaphoreGive(otaMutex);
        } else {
          reject = "ota ocupado";
        }
        if (accepted) {
          Serial.printf("[OTA] pedido recebido: %s\n", otaUrl);
        } else {
          Serial.printf("[OTA] comando rejeitado: %s\n", reject);
          if (otaState != 1) otaState = 2;
          setOtaError(reject);
          forcePublish = true;
        }
      }
      wdtBeatMqtt();  // progresso: comando processado
    }

    uint32_t now = millis();
    if (!mqtt.connected()) {
      mqttOnline = false;
      serviceRollback(false);  // quebra a continuidade dos 5 min
      if (mqttWasConnected) {
        // Queda detectada: estavel >=60 s -> tentativa imediata;
        // flap curto conta como falha e continua a escada.
        mqttWasConnected = false;
        bool stable = mqttBackoff.up &&
                      (int32_t)(now - mqttBackoff.upSinceMs) >= (int32_t)BACKOFF_STABLE_MS;
        mqttBackoff.up = false;
        mqttDownSinceMs = now;
        mqttAttemptsInOutage = 0;
        if (stable) {
          mqttBackoff.failures = 0;
          mqttBackoff.nextAttemptMs = now;
        } else {
          mqttBackoff.failures++;
          backoffSchedule(mqttBackoff, MQTT_BACKOFF_MS, 5, now, 4000, 60000);
        }
        Serial.println("[MQTT] desconectou");
      }
      bool ready = WiFi.status() == WL_CONNECTED && timeValid();
      if (ready && backoffDue(now, mqttBackoff.nextAttemptMs)) {
        mqttAttempts = mqttAttempts + 1;
        mqttAttemptsInOutage++;
        wdtMqttPhase = MQTT_CONNECTING;
        wdtBeatMqtt();
        uint32_t attemptStartMs = millis();
        int mqttState = 0;
        MqttConnectResult result = connectMqtt(&mqttState);
        wdtMqttPhase = MQTT_NORMAL;
        wdtBeatMqtt();
        uint32_t attemptEndMs = millis();
        if (result == MQTT_CONN_OK) {
          mqttWasConnected = true;
          mqttBackoff.up = true;
          mqttBackoff.upSinceMs = attemptEndMs;
          Serial.printf("[MQTT] conectado (apos %lu s, %lu tentativas)\n",
                        (unsigned long)((attemptEndMs - mqttDownSinceMs) / 1000),
                        (unsigned long)mqttAttemptsInOutage);
          mqttAttemptsInOutage = 0;
        } else if (result == MQTT_CONN_FAILED) {
          // Espera medida do FIM da tentativa falha. Auth
          // recusada (state 4/5) salta direto para 60 s.
          if (mqttState == 4 || mqttState == 5) {
            mqttBackoff.failures = 5;
          } else {
            mqttBackoff.failures++;
          }
          uint32_t wait = backoffSchedule(mqttBackoff, MQTT_BACKOFF_MS, 5,
                                          attemptEndMs, 4000, 60000);
          if (mqttAttemptsInOutage == 1 ||
              attemptEndMs - lastMqttFailLogMs >= 60000) {
            lastMqttFailLogMs = attemptEndMs;
            Serial.printf("[MQTT] falhou estado=%d duracao=%lu ms heap=%u "
                          "(proxima tentativa em %lu s)\n",
                          mqttState,
                          (unsigned long)(attemptEndMs - attemptStartMs),
                          (unsigned)ESP.getFreeHeap(),
                          (unsigned long)(wait / 1000));
          }
        }
        // MQTT_CONN_NOT_READY: pre-requisito sumiu no meio; nao agenda
        // nem conta como falha (tentativa ja contada e rara).
      }
    } else {
      mqtt.loop();
      backoffTickStable(mqttBackoff, now);
      uint32_t intervalMs = publishIntervalS * 1000UL;
      bool publishDue = forcePublish || now - lastPublishMs >= intervalMs;
      if (publishDue && backoffDue(now, publishBackoff.nextAttemptMs)) {
        bool published = publishState();
        serviceRollback(published);
        if (published) {
          lastPublishMs = millis();
          forcePublish = false;
          publishBackoff.failures = 0;
          publishFailLogIssued = false;
          Serial.println("[MQTT] state publicado");
        } else {
          // forcePublish mantido; repeticao gated pelo backoff
          // (2/4/8/10 s), sem flood de Serial nem JSON inteiro.
          publishFailures = publishFailures + 1;
          publishBackoff.failures++;
          uint32_t wait = backoffSchedule(publishBackoff, PUBLISH_BACKOFF_MS,
                                          4, millis(), 2000, 10000);
          if (!publishFailLogIssued ||
              millis() - lastPublishFailLogMs >= 60000) {
            publishFailLogIssued = true;
            lastPublishFailLogMs = millis();
            Serial.printf("[MQTT] publish FALHOU (falhas=%lu, proxima em %lu s)\n",
                          (unsigned long)publishBackoff.failures,
                          (unsigned long)(wait / 1000));
          }
        }
      }
    }
    wdtBeatMqtt();  // fim do ciclo: progresso da tarefa
    vTaskDelay(pdMS_TO_TICKS(50));
  }
}

// Display OLED: tarefa propria, atualiza 1x por segundo somente
// quando algo mudou. Nunca bloqueia MQTT/Wi-Fi; o desenho passa
// pelo mutex do I2C. Sem display, tenta de novo a cada 10 s e a
// estacao segue funcionando normalmente.
static uint32_t bootSplashUntilMs = 0;  // tela de boot com a versao

static bool beginOledLocked() {
  const uint8_t addresses[] = {OLED_I2C_ADDRESS, 0x3D};
  for (uint8_t address : addresses) {
    Wire.beginTransmission(address);
    if (Wire.endTransmission() != 0) continue;
    if (oled.begin(SSD1306_SWITCHCAPVCC, address)) {
      oledOk = true;
      // Tela de inicializacao: nome e versao por alguns segundos
      // a cada boot/reset (inclusive apos OTA), para identificar
      // a versao que subiu. Depois volta a tela normal original.
      oled.clearDisplay();
      oled.setTextColor(SSD1306_WHITE);
      oled.setTextSize(1);
      oled.setCursor(31, 4);  // "Painel Clima" centralizado
      oled.println("Painel Clima");
      oled.setTextSize(3);
      oled.setCursor(10, 24);  // "vX.Y.Z" grande, centralizado
      oled.println("v" FIRMWARE_VERSION);
      oled.setTextSize(1);
      oled.setCursor(37, 56);
      oled.println("iniciando...");
      oled.display();
      bootSplashUntilMs = millis() + 4000;
      Serial.printf("[OLED] encontrado em I2C 0x%02X\n", address);
      return true;
    }
  }
  oledOk = false;
  return false;
}

static void drawOledLocked(const Reading &r, bool wifiOk, bool mqttOk) {
  oled.clearDisplay();
  oled.setTextColor(SSD1306_WHITE);
  oled.setTextSize(1);
  oled.setCursor(0, 0);
  oled.print("CLIMA");
  if (r.lightRaw >= 0) {
    oled.setCursor(36, 0);
    oled.printf("L:%.0f%%", r.lightPct);
  }
  oled.setCursor(74, 0);
  oled.printf("W:%s M:%s", wifiOk ? "OK" : "--", mqttOk ? "OK" : "--");
  oled.drawLine(0, 9, 127, 9, SSD1306_WHITE);

  oled.setTextSize(2);
  if (validReading(r)) {
    oled.setCursor(0, 12);
    oled.printf("%.1f C", r.temperatureC);
    oled.setCursor(0, 30);
    oled.printf("%.1f %%UR", r.humidityPct);
    oled.setCursor(0, 48);
    oled.printf("%.1f hPa", r.pressureHpa);
  } else {
    oled.setCursor(0, 12);
    oled.print("SENSOR ?");
    oled.setTextSize(1);
    oled.setCursor(0, 36);
    oled.print("sem leitura valida");
  }
  oled.display();
}

static void drawOtaLocked(int progress) {
  oled.clearDisplay();
  oled.setTextColor(SSD1306_WHITE);
  oled.setTextSize(1);
  oled.setCursor(0, 8);
  oled.print("ATUALIZANDO FIRMWARE");
  oled.setTextSize(3);
  oled.setCursor(0, 32);
  if (progress >= 0) {
    oled.printf("%d%%", progress);
  } else {
    // Total desconhecido (chunked): KB baixados, sem % inventado.
    oled.setTextSize(2);
    oled.printf("%d KB", otaDownloadedKb);
  }
  oled.display();
}


// Paginas MPU do OLED (v1.8.0), visual da previa aprovada por
// Paulo em 2027-01-01 (previa-telas-mpu6050.png): cabecalho
// "MPU6050  CUBO"/"MPU6050  NIVEL", cubo grande com
// "roll .. pitch .." no rodape, nivel com circulo grande a
// esquerda e barras ax/ay/az/gx/gy/gz a direita. Desenho so no
// framebuffer local (sem mutex); quem chama transfere com
// oled.display() sob o i2cMutex (a biblioteca transfere a
// 400 kHz, ~23 ms, e restaura 100 kHz depois). Fonte GFX
// minima e 6x8: rotulos saem maiores que na previa, layout e
// o mesmo. Selo "NIVELADO" (ou "tilt ..") entra no espaco
// vazio a direita do cabecalho da pagina nivel.
static void drawCubePage(const MotionShared &ms) {
  oled.clearDisplay();
  oled.setTextColor(SSD1306_WHITE);
  oled.setTextSize(1);
  oled.setCursor(0, 0);
  oled.print("MPU6050  CUBO");
  if (!ms.ok) {
    oled.setCursor(31, 26);
    oled.print("MPU AUSENTE");
    oled.setCursor(28, 38);
    oled.print("mpu_ok=false");
    return;
  }
  float pitch = 0, roll = 0;
  oledPitchRollDeg(ms.filtAx, ms.filtAy, ms.filtAz, &pitch, &roll);
  float vx[8], vy[8];
  for (int i = 0; i < 8; i++) oledCubeVertex(i, pitch, roll, &vx[i], &vy[i]);
  for (int e = 0; e < 12; e++) {
    int a = OLED_CUBE_EDGES[e][0], b = OLED_CUBE_EDGES[e][1];
    oled.drawLine((int)lroundf(vx[a]), (int)lroundf(vy[a]),
                  (int)lroundf(vx[b]), (int)lroundf(vy[b]), SSD1306_WHITE);
  }
  for (int i = 0; i < 8; i++) {  // vertices marcados, como na previa
    oled.fillCircle((int)lroundf(vx[i]), (int)lroundf(vy[i]), 1,
                    SSD1306_WHITE);
  }
  oled.setCursor(0, 56);
  oled.printf("roll %.1f  pitch %.1f", roll, pitch);
}

static void drawLevelPage(const MotionShared &ms) {
  oled.clearDisplay();
  oled.setTextColor(SSD1306_WHITE);
  oled.setTextSize(1);
  oled.setCursor(0, 0);
  oled.print("MPU6050  NIVEL");
  if (!ms.ok) {
    oled.setCursor(31, 26);
    oled.print("MPU AUSENTE");
    oled.setCursor(28, 38);
    oled.print("mpu_ok=false");
    return;
  }
  // Selo no cabecalho: nivelado (tilt <=3 graus vs baseline)
  // ou o tilt atual quando inclinado.
  if (ms.baselineOk && ms.tiltDeg <= 3.0f) {
    oled.fillRect(78, 0, 50, 9, SSD1306_WHITE);
    oled.setTextColor(SSD1306_BLACK);
    oled.setCursor(79, 1);
    oled.print("NIVELADO");
    oled.setTextColor(SSD1306_WHITE);
  } else {
    oled.setCursor(82, 0);
    oled.printf("tilt %.0f", ms.tiltDeg);
  }
  float pitch = 0, roll = 0;
  oledPitchRollDeg(ms.filtAx, ms.filtAy, ms.filtAz, &pitch, &roll);
  const int cx = 30, cy = 38, radius = 21;
  oled.drawCircle(cx, cy, radius, SSD1306_WHITE);
  oled.drawCircle(cx, cy, 9, SSD1306_WHITE);  // alvo central da previa
  oled.drawLine(cx - radius, cy, cx + radius, cy, SSD1306_WHITE);
  oled.drawLine(cx, cy - radius, cx, cy + radius, SSD1306_WHITE);
  float ox = 0, oy = 0;
  oledBubbleOffset(pitch, roll, radius - 7, &ox, &oy);  // clamp radial
  oled.drawCircle(cx + (int)lroundf(ox), cy + (int)lroundf(oy), 6,
                  SSD1306_WHITE);  // bolha vazada, como na previa
  // Barras dos 6 eixos com zero central: accel satura em
  // +-1,5 g, gyro (corrigido) em +-120 graus/s.
  const char *labels[6] = {"ax", "ay", "az", "gx", "gy", "gz"};
  const float values[6] = {ms.ax, ms.ay, ms.az, ms.gx, ms.gy, ms.gz};
  const float scales[6] = {1.5f, 1.5f, 1.5f, 120.0f, 120.0f, 120.0f};
  const int barX = 86, barW = 40, barCenter = barX + barW / 2;
  for (int i = 0; i < 6; i++) {
    int y = 14 + i * 8;
    oled.setCursor(72, y);
    oled.print(labels[i]);
    oled.drawRect(barX, y, barW, 6, SSD1306_WHITE);
    int px = oledBarPx(values[i], scales[i], barW / 2 - 1);
    if (px > 0) oled.fillRect(barCenter, y + 1, px, 4, SSD1306_WHITE);
    if (px < 0) oled.fillRect(barCenter + px, y + 1, -px, 4, SSD1306_WHITE);
    oled.drawLine(barCenter, y, barCenter, y + 5, SSD1306_WHITE);
  }
}

// Assinatura quantizada p/ redesenhar so quando muda o bastante
// (pitch/roll/tilt de 1 grau, accel de 0,02 g, gyro de 3 dps).
static uint32_t mpuPageSignature(int page, const MotionShared &ms) {
  uint32_t sig = 2166136261u ^ (uint32_t)page;
  auto mix = [&sig](int32_t v) {
    sig ^= (uint32_t)(v + 100000);
    sig *= 16777619u;
  };
  mix(ms.ok ? 1 : 0);
  if (!ms.ok) return sig;
  float pitch = 0, roll = 0;
  oledPitchRollDeg(ms.filtAx, ms.filtAy, ms.filtAz, &pitch, &roll);
  mix((int32_t)lroundf(pitch));
  mix((int32_t)lroundf(roll));
  mix((int32_t)lroundf(ms.tiltDeg));
  mix(ms.baselineOk ? 1 : 0);
  mix((int32_t)lroundf(ms.ax * 50));
  mix((int32_t)lroundf(ms.ay * 50));
  mix((int32_t)lroundf(ms.az * 50));
  mix((int32_t)lroundf(ms.gx / 3));
  mix((int32_t)lroundf(ms.gy / 3));
  mix((int32_t)lroundf(ms.gz / 3));
  return sig;
}

static void displayTask(void *parameter) {
  (void)parameter;
  wdtBeatDisplay();
  uint32_t lastSequence = UINT32_MAX;
  int lastState = -1;
  uint32_t lastOledTryMs = 0;
  bool oledPowered = true;
  int appliedDim = -1;  // -1=desconhecido, 0=brilho normal, 1=dim noturno
  int lastPage = -1;
  uint32_t lastMpuSig = UINT32_MAX;
  uint32_t lastMpuDrawMs = 0;
  OledPages pagesSnap;   // ultimo snapshot (motionMutex)
  MotionShared msSnap;

  for (;;) {
    // Paginas por dois toques: expira a janela de 30 s aqui
    // (volta ao clima) e tira o snapshot p/ desenhar. Durante o
    // OTA a tela acende para mostrar o progresso, mesmo se
    // estava desligada por comando; dois toques fazem o mesmo
    // por ~30 s, mesmo no noturno ou com display=off manual;
    // ao expirar, brilho/dim/off anteriores sao restaurados
    // pelos blocos abaixo (nunca prende numa pagina MPU).
    if (xSemaphoreTake(motionMutex, pdMS_TO_TICKS(20)) == pdTRUE) {
      oledPagesTick(oledPages, millis());
      pagesSnap = oledPages;
      msSnap = motionShared;
      xSemaphoreGive(motionMutex);
    }
    bool tapWake = oledPagesWakeActive(pagesSnap, millis());
    int page = tapWake ? pagesSnap.page : OLED_PAGE_CLIMA;
    if (!displayOn && otaState != 1 && !tapWake) {
      if (oledOk && oledPowered) {
        if (xSemaphoreTake(i2cMutex, pdMS_TO_TICKS(500)) == pdTRUE) {
          oled.ssd1306_command(SSD1306_DISPLAYOFF);
          oledPowered = false;
          xSemaphoreGive(i2cMutex);
        }
      }
      displayDelayBeat(100);  // responsivo ao acordar por toques
      continue;
    }
    if (oledOk && !oledPowered) {
      if (xSemaphoreTake(i2cMutex, pdMS_TO_TICKS(500)) == pdTRUE) {
        oled.ssd1306_command(SSD1306_DISPLAYON);
        oledPowered = true;
        appliedDim = -1;  // reaplica o brilho do modo ao religar
        xSemaphoreGive(i2cMutex);
      }
      lastSequence = UINT32_MAX;  // forca redesenho ao religar
      lastState = -1;
      lastPage = -1;
      lastMpuSig = UINT32_MAX;
    }
    if (!oledOk) {
      if (millis() - lastOledTryMs >= 10000) {
        lastOledTryMs = millis();
        if (xSemaphoreTake(i2cMutex, pdMS_TO_TICKS(500)) == pdTRUE) {
          if (!beginOledLocked()) {
            Serial.println("[OLED] nao encontrado em 0x3C/0x3D; estacao segue sem display");
          }
          xSemaphoreGive(i2cMutex);
        }
        lastSequence = UINT32_MAX;  // forca redesenho ao aparecer
        lastPage = -1;
        lastMpuSig = UINT32_MAX;
        appliedDim = -1;
      }
      displayDelayBeat(500);
      continue;
    }

    // Brilho do modo noturno: dim minimo no noturno, normal
    // fora dele e durante o OTA/janela dos toques (legivel).
    {
      int wantDim = (nightActive && otaState != 1 && !tapWake) ? 1 : 0;
      if (wantDim != appliedDim) {
        if (xSemaphoreTake(i2cMutex, pdMS_TO_TICKS(500)) == pdTRUE) {
          oled.dim(wantDim == 1);
          appliedDim = wantDim;
          xSemaphoreGive(i2cMutex);
          Serial.printf("[OLED] brilho %s\n", wantDim ? "minimo (noturno)" : "normal");
        }
      }
    }

    // Segura a tela de boot (nome + versao) por ~4 s; OTA tem
    // prioridade e interrompe o splash se comecar nesse meio.
    if (otaState != 1 && (int32_t)(millis() - bootSplashUntilMs) < 0) {
      displayDelayBeat(200);
      continue;
    }

    if (otaState == 1) {
      int state = 1000 + (otaProgress >= 0 ? otaProgress : otaDownloadedKb);
      if (state != lastState) {
        lastState = state;
        lastMpuSig = UINT32_MAX;  // framebuffer virou tela de OTA
        if (xSemaphoreTake(i2cMutex, pdMS_TO_TICKS(500)) == pdTRUE) {
          drawOtaLocked(otaProgress);
          xSemaphoreGive(i2cMutex);
        }
      }
      displayDelayBeat(200);
      continue;
    }

    if (page != OLED_PAGE_CLIMA) {
      // Paginas MPU: no maximo ~12 fps e so quando a assinatura
      // quantizada muda. Desenho no framebuffer local sem mutex;
      // mutex so na transferencia (oled.display(), ~23 ms a
      // 400 kHz). Heartbeat antes/depois: redesenho nao segura
      // a tarefa alem disso (prazo do watchdog e 30 s).
      uint32_t sig = mpuPageSignature(page, msSnap);
      uint32_t nowMs = millis();
      if ((sig != lastMpuSig || page != lastPage) &&
          nowMs - lastMpuDrawMs >= 80) {
        lastMpuDrawMs = nowMs;
        wdtBeatDisplay();
        if (page == OLED_PAGE_CUBO) drawCubePage(msSnap);
        else drawLevelPage(msSnap);
        if (xSemaphoreTake(i2cMutex, pdMS_TO_TICKS(500)) == pdTRUE) {
          oled.display();
          xSemaphoreGive(i2cMutex);
          lastMpuSig = sig;
          lastPage = page;
        }
        wdtBeatDisplay();
      }
      lastSequence = UINT32_MAX;  // clima redesenha ao voltar
      lastState = -1;
      displayDelayBeat(50);
      continue;
    }

    Reading r;
    if (xSemaphoreTake(readingMutex, pdMS_TO_TICKS(100)) == pdTRUE) {
      r = latest;
      xSemaphoreGive(readingMutex);
    }
    bool wifiOk = (WiFi.status() == WL_CONNECTED);
    int state = (wifiOk ? 2 : 0) | (mqttOnline ? 1 : 0) | (tapWake ? 4 : 0);
    if (r.sequence != lastSequence || state != lastState ||
        lastPage != OLED_PAGE_CLIMA) {
      lastSequence = r.sequence;
      lastState = state;
      lastPage = OLED_PAGE_CLIMA;
      if (xSemaphoreTake(i2cMutex, pdMS_TO_TICKS(500)) == pdTRUE) {
        drawOledLocked(r, wifiOk, mqttOnline);  // tela do clima intacta
        xSemaphoreGive(i2cMutex);
      }
    }
    displayDelayBeat(200);
  }
}

// OTA executado no loop(), fora da tarefa MQTT: o MQTT continua
// publicando estado/progresso enquanto o .bin baixa.
//
// Seguranca: o SHA-256 esperado chega pelo comando MQTT, canal
// TLS autenticado com a credencial do projeto. E esse hash que
// garante que o binario gravado e exatamente o anunciado; por
// isso o download HTTPS usa setInsecure() (sem validar o
// certificado do servidor de arquivos) sem abrir mao da
// verificacao: se o hash calculado nao conferir, Update.abort()
// e nada muda. Sem hash valido, nao ha atualizacao.
static void otaFail(const char *error, bool updateBegun) {
  // Volta a fase normal ANTES de qualquer retorno: o watchdog
  // nao pode cobrar prazo de OTA de um loop ja recuperado.
  wdtLoopPhase = LOOP_NORMAL;
  wdtBeatLoop();
  if (updateBegun) Update.abort();
  setOtaError(error);
  otaState = 2;
  if (otaMutex && xSemaphoreTake(otaMutex, pdMS_TO_TICKS(100)) == pdTRUE) {
    otaRunning = false;
    xSemaphoreGive(otaMutex);
  } else {
    otaRunning = false;
  }
  Serial.printf("[OTA] heap minimo no download: %lu bytes\n",
                (unsigned long)otaHeapMin);
  forcePublish = true;
  Serial.printf("[OTA] FALHOU: %s (segue na v%s)\n", error, FIRMWARE_VERSION);
}

// Destino do download OTA: recebe os bytes ja desembrulhados
// pelo HTTPClient (writeToStream remove o enquadramento chunked
// e trata resposta sem Content-Length; o stream cru NAO faz
// isso e gravaria os cabecalhos de chunk na flash). Cada bloco
// entra no SHA-256 e na particao inativa, com limite duro pelo
// tamanho da particao e o prazo total de 5 min: estourar
// qualquer um devolve escrita curta, o HTTPClient aborta e o
// performOta descarta tudo com Update.abort().
class OtaSink : public Stream {
 public:
  OtaSink(mbedtls_sha256_context *sha, size_t limit, int total,
          uint32_t startMs)
      : sha_(sha), limit_(limit), total_(total), startMs_(startMs) {}
  size_t written = 0;
  bool tooBig = false;
  bool deadlineExceeded = false;
  bool writeFailed = false;

  size_t write(const uint8_t *buffer, size_t size) override {
    if (millis() - startMs_ > OTA_DEADLINE_MS) {
      deadlineExceeded = true;
      return 0;
    }
    if (written + size > limit_) {
      tooBig = true;
      return 0;
    }
    uint32_t heapNow = ESP.getFreeHeap();
    if (heapNow < otaHeapMin) otaHeapMin = heapNow;
    mbedtls_sha256_update(sha_, buffer, size);
    if (Update.write(const_cast<uint8_t *>(buffer), size) != size) {
      Serial.print("[OTA] escrita falhou: ");
      Serial.println(Update.errorString());
      writeFailed = true;
      return 0;
    }
    written += size;
    // Progresso real de download alimenta o watchdog (throttle
    // de 500 ms); escrita curta/falha nao bate.
    {
      uint32_t nowMs = millis();
      if (nowMs - lastBeatMs_ >= 500) {
        lastBeatMs_ = nowMs;
        wdtBeatLoop();
      }
    }
    otaDownloadedKb = (int)(written / 1024);
    if (total_ > 0) {
      int percent = (int)((int64_t)written * 100 / total_);
      if (percent != otaProgress) {
        otaProgress = percent;
        if (percent % 5 == 0) {
          forcePublish = true;  // tarefa MQTT publica o progresso
          Serial.printf("[OTA] %d%% (%u/%d bytes)\n", percent,
                        (unsigned)written, total_);
        }
      }
    } else if (otaDownloadedKb != lastLoggedKb_ &&
               otaDownloadedKb % 64 == 0) {
      lastLoggedKb_ = otaDownloadedKb;
      forcePublish = true;
      Serial.printf("[OTA] %d KB baixados (sem content-length)\n",
                    otaDownloadedKb);
    }
    return size;
  }
  size_t write(uint8_t b) override { return write(&b, 1); }
  int available() override { return 0; }
  int read() override { return -1; }
  int peek() override { return -1; }

 private:
  mbedtls_sha256_context *sha_;
  size_t limit_;
  int total_;
  uint32_t startMs_;
  int lastLoggedKb_ = -1;
  uint32_t lastBeatMs_ = 0;
};

// url/sha256 sao copias locais feitas pelo loop() sob otaMutex:
// nenhum comando novo altera o que esta em download.
static void performOta(const char *url, const char *sha256) {
  uint32_t otaStartMs = millis();
  wdtOtaStartMs = otaStartMs;
  wdtLoopPhase = LOOP_OTA_PRE;
  wdtBeatLoop();
  otaAttempted = true;
  otaLastAttemptMs = otaStartMs;
  if (timeValid()) otaLastAttemptEpoch = (uint32_t)time(nullptr);
  otaState = 1;
  otaProgress = 0;
  otaHeapMin = ESP.getFreeHeap();
  setOtaError("");
  forcePublish = true;
  Serial.printf("[OTA] baixando %s\n", url);
  Serial.printf("[OTA] sha256 esperado: %s\n", sha256);
  Serial.printf("[OTA] heap livre no inicio: %lu bytes\n",
                (unsigned long)otaHeapMin);

  if (WiFi.status() != WL_CONNECTED) {
    otaFail("sem wifi", false);
    return;
  }

  WiFiClientSecure downloadClient;
  downloadClient.setConnectionTimeout(10000);  // ms
  downloadClient.setHandshakeTimeout(15);      // segundos
  // Ver comentario acima: a integridade vem do hash do comando
  // MQTT/TLS, nao do certificado do servidor de download.
  downloadClient.setInsecure();
  downloadClient.setTimeout(15);

  HTTPClient http;
  http.setConnectTimeout(10000);
  http.setTimeout(15000);
  // GitHub Releases responde com redirect para o arquivo final.
  http.setFollowRedirects(HTTPC_STRICT_FOLLOW_REDIRECTS);
  if (!http.begin(downloadClient, url)) {
    otaFail("url invalida", false);
    return;
  }
  int httpCode = http.GET();
  if (httpCode != HTTP_CODE_OK) {
    char error[48];
    snprintf(error, sizeof(error), "http %d", httpCode);
    http.end();
    otaFail(error, false);
    return;
  }
  if (millis() - otaStartMs > OTA_DEADLINE_MS) {
    http.end();
    otaFail("prazo ota excedido (5 min)", false);
    return;
  }
  // total <= 0: servidor nao mandou Content-Length (chunked ou
  // conexao ate fechar). Aceito desde a v1.4.1: o limite passa a
  // ser o tamanho da particao OTA, o prazo de 5 min continua e
  // o SHA-256 continua decidindo antes de finalizar.
  int total = http.getSize();
  size_t limit = 0;
#ifdef HAVE_ESP_OTA_OPS
  const esp_partition_t *next = esp_ota_get_next_update_partition(nullptr);
  if (!next) {
    http.end();
    otaFail("sem particao ota", false);
    return;
  }
  limit = next->size;
  if (total > 0 && (size_t)total > limit) {
    Serial.printf("[OTA] .bin de %d bytes maior que a particao %s (%lu bytes)\n",
                  total, next->label, (unsigned long)limit);
    http.end();
    otaFail("bin maior que a particao", false);
    return;
  }
#else
  if (total <= 0) {
    http.end();
    otaFail("sem content-length", false);
    return;
  }
  limit = (size_t)total;
#endif
  if (total <= 0) {
    otaProgress = -1;  // sem % honesto: progresso em KB
    Serial.printf("[OTA] sem content-length; limite = particao (%lu bytes)\n",
                  (unsigned long)limit);
  }
  otaDownloadedKb = 0;
  // Duas sessoes TLS simultaneas (MQTT + download) comem heap
  // interno; abaixo do limiar, aborta limpo antes de gravar.
  uint32_t freeHeap = ESP.getFreeHeap();
  if (freeHeap < otaHeapMin) otaHeapMin = freeHeap;
  if (freeHeap < OTA_MIN_HEAP) {
    Serial.printf("[OTA] heap livre %lu abaixo do minimo %lu; abortando\n",
                  (unsigned long)freeHeap, (unsigned long)OTA_MIN_HEAP);
    http.end();
    otaFail("heap insuficiente", false);
    return;
  }
  if (!Update.begin(total > 0 ? (size_t)total : UPDATE_SIZE_UNKNOWN)) {
    Serial.print("[OTA] Update.begin falhou: ");
    Serial.println(Update.errorString());
    http.end();
    otaFail("update begin falhou", false);
    return;
  }

  // GET ok e Update.begin ok: daqui em diante vale o prazo de
  // stall de 60 s sem progresso (+ teto absoluto de 360 s).
  wdtLoopPhase = LOOP_OTA_DOWNLOAD;
  wdtBeatLoop();

  mbedtls_sha256_context sha;
  mbedtls_sha256_init(&sha);
  mbedtls_sha256_starts(&sha, 0);  // 0 = SHA-256

  OtaSink sink(&sha, limit, total, otaStartMs);
  int streamed = http.writeToStream(&sink);
  http.end();
  wdtLoopPhase = LOOP_OTA_FINALIZE;
  wdtBeatLoop();

  uint8_t digest[32];
  mbedtls_sha256_finish(&sha, digest);
  mbedtls_sha256_free(&sha);

  Serial.printf("[OTA] heap minimo no download: %lu bytes\n",
                (unsigned long)otaHeapMin);
  if (sink.deadlineExceeded) {
    otaFail("prazo ota excedido (5 min)", true);
    return;
  }
  if (sink.tooBig) {
    Serial.printf("[OTA] download passou do limite da particao (%lu bytes)\n",
                  (unsigned long)limit);
    otaFail("bin maior que a particao", true);
    return;
  }
  if (sink.writeFailed) {
    otaFail("escrita na flash falhou", true);
    return;
  }
  if (streamed < 0 || (size_t)streamed != sink.written ||
      sink.written == 0 || (total > 0 && sink.written != (size_t)total)) {
    Serial.printf("[OTA] download incompleto: %u bytes (retorno %d, esperado %d)\n",
                  (unsigned)sink.written, streamed, total);
    otaFail("download incompleto", true);
    return;
  }

  char hex[65];
  for (int i = 0; i < 32; i++) {
    snprintf(hex + i * 2, 3, "%02x", digest[i]);
  }
  hex[64] = '\0';
  Serial.printf("[OTA] sha256 calculado: %s\n", hex);
  if (strcmp(hex, sha256) != 0) {
    // Hash nao confere: descarta tudo e segue na versao atual.
    otaFail("sha256 nao confere", true);
    return;
  }
  wdtBeatLoop();
  if (!Update.end(true)) {
    Serial.print("[OTA] Update.end falhou: ");
    Serial.println(Update.errorString());
    otaFail("update end falhou", true);
    return;
  }

  otaProgress = 100;
  otaState = 0;
  if (otaMutex && xSemaphoreTake(otaMutex, pdMS_TO_TICKS(100)) == pdTRUE) {
    otaRunning = false;
    xSemaphoreGive(otaMutex);
  } else {
    otaRunning = false;
  }
  wdtLoopPhase = LOOP_NORMAL;
  wdtBeatLoop();
  forcePublish = true;
  Serial.println("[OTA] hash conferiu, firmware gravado; reiniciando");
  // Da tempo de a tarefa MQTT publicar o estado final antes do boot.
  vTaskDelay(pdMS_TO_TICKS(1500));
  ESP.restart();
}

void setup() {
  Serial.begin(115200);
  delay(500);
  Serial.println("\nESP32-S3 + BME280 + MQTT/TLS v" FIRMWARE_VERSION);

  readingMutex = xSemaphoreCreateMutex();
  i2cMutex = xSemaphoreCreateMutex();
  otaMutex = xSemaphoreCreateMutex();
  motionMutex = xSemaphoreCreateMutex();
  commandQueue = xQueueCreate(8, sizeof(Command));
  if (!readingMutex || !i2cMutex || !otaMutex || !motionMutex || !commandQueue) {
    Serial.println("[FATAL] falha ao criar recursos FreeRTOS; reiniciando");
    delay(1000);
    ESP.restart();
  }

  // Watchdog supervisor desde cedo: vigia os checkpoints do
  // setup (60 s entre eles) e depois loop/MQTT/display.
  wdtInit();
  BaseType_t wdtOk = xTaskCreatePinnedToCore(wdtTask, "wdtTask", 4096, nullptr, 2, nullptr, 1);
  if (wdtOk != pdPASS) {
    Serial.println("[FATAL] falha ao criar wdtTask; reiniciando");
    delay(1000);
    ESP.restart();
  }
  wdtBeatSetup();

  pinMode(0, INPUT_PULLUP);  // BOOT: segurar 10 s limpa a NVS
  pinMode(MPU6050_INT_PIN, INPUT);  // INT reservado; amostragem por polling
  pinMode(LDR_ADC_PIN, INPUT);
  analogReadResolution(12);
  analogSetPinAttenuation(LDR_ADC_PIN, ADC_11db);  // faixa ~0..3,1 V
  loadLightCalibration();
  loadNightMode();
  loadMotionBaseline();
  loadCredentials();
  wdtBeatSetup();

  snprintf(cmdTopic, sizeof(cmdTopic), "%s/cmd", credTopicPrefix);
  snprintf(stateTopic, sizeof(stateTopic), "%s/state", credTopicPrefix);
  snprintf(availabilityTopic, sizeof(availabilityTopic),
           "%s/availability", credTopicPrefix);

  uint64_t mac = ESP.getEfuseMac();
  snprintf(clientId, sizeof(clientId), "esp32-clima-%04X%08X",
           (unsigned)(mac >> 32), (unsigned)mac);

  beginSensor();
  readSensor();
  wdtBeatSetup();
  Wire.begin(BME280_SDA_PIN, BME280_SCL_PIN);
  if (xSemaphoreTake(i2cMutex, pdMS_TO_TICKS(500)) == pdTRUE) {
    if (!beginOledLocked()) {
      Serial.println("[OLED] nao encontrado em 0x3C/0x3D; estacao segue sem display");
    }
    xSemaphoreGive(i2cMutex);
  }
  wdtBeatSetup();

  // Wi-Fi: modo uma vez, sem auto-reconnect do core e sem gravar
  // credencial na NVS do Wi-Fi -- quem agenda e o backoff.
  WiFi.persistent(false);
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(false);

  tlsClient.setCACert(MQTT_ROOT_CA);
  tlsClient.setConnectionTimeout(10000);  // ms
  tlsClient.setHandshakeTimeout(15);      // segundos
  mqtt.setServer(credMqttHost, credMqttPort);  // guarda o ponteiro: buffer estatico
  mqtt.setCallback(mqttCallback);
  mqtt.setKeepAlive(30);
  mqtt.setSocketTimeout(4);  // busy-wait do CONNACK nao faminta o idle/TWDT
  mqtt.setBufferSize(2048);  // JSON com campos do MPU-6050

  BaseType_t ledOk = xTaskCreatePinnedToCore(ledTask, "ledTask", 2048, nullptr, 1, nullptr, 1);
  BaseType_t mqttOk = xTaskCreatePinnedToCore(mqttTask, "mqttTask", 12288, nullptr, 2, nullptr, 0);
  BaseType_t displayOk = xTaskCreatePinnedToCore(displayTask, "displayTask", 4096, nullptr, 1, nullptr, 1);
  BaseType_t mpuOk = xTaskCreatePinnedToCore(mpuTask, "mpuTask", 6144, nullptr, 2, nullptr, 1);
  if (ledOk != pdPASS || mqttOk != pdPASS || displayOk != pdPASS || mpuOk != pdPASS) {
    Serial.println("[FATAL] falha ao criar tarefa FreeRTOS; reiniciando");
    delay(1000);
    ESP.restart();
  }
  // Fim do setup: loop/MQTT/display/MPU passam a ser cobrados
  // (tarefas so apos o 1o heartbeat; 10 s para armar).
  wdtBeatSetup();
  wdtBeatLoop();
  wdtSetupDoneMs = millis();
  wdtSetupDone = true;
}

void loop() {
  char url[384];
  char sha256[65];
  bool startOta = false;
  if (otaMutex && xSemaphoreTake(otaMutex, pdMS_TO_TICKS(100)) == pdTRUE) {
    if (otaPending && !otaRunning) {
      snprintf(url, sizeof(url), "%s", otaUrl);
      snprintf(sha256, sizeof(sha256), "%s", otaSha256);
      otaPending = false;
      otaRunning = true;  // transicao atomica sob o mutex
      startOta = true;
    }
    xSemaphoreGive(otaMutex);
  }
  if (startOta) {
    performOta(url, sha256);  // bloqueia o loop, nao a tarefa MQTT
  }
  serviceBootButtonReset();
  readSensor();
  wdtBeatLoop();
  vTaskDelay(pdMS_TO_TICKS(2000));
}
