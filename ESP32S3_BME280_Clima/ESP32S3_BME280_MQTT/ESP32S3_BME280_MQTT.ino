/*
  ESP32-S3 + BME280 + OLED SSD1306 + MQTT/TLS - v1.3.1

  Estacao de clima: le temperatura, umidade e pressao barometrica
  do BME280 por I2C e publica o estado retido via MQTT/TLS para
  o Painel do Clima ler remotamente.

  Topicos:
    esp32-clima/state         JSON retido (leitura + saude da placa)
    esp32-clima/availability  online/offline retido (Last Will)
    esp32-clima/cmd           comandos, nunca retidos:
                              status | interval=5..3600 | display=on | display=off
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
  Risco residual, sem maquiagem: o .bin carrega os segredos
  compilados e quem tiver a credencial MQTT pode comandar um
  OTA. A mitigacao de fundo (segredos na NVS + assinatura do
  binario) fica para uma versao futura. Detalhes no README.
  Exige esquema de particoes com slots OTA (a primeira gravacao
  com OTA e via USB).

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
  HTTPClient, Update e mbedtls ja vem no core ESP32 do
  Arduino IDE; nada a instalar para o OTA.

  Placa: ESP32-S3 N16R8, Flash 16MB, PSRAM OPI,
  USB CDC On Boot Enabled, Monitor Serial em 115200.
  Segredos ficam somente em secrets.h (nao versionar).
  Detalhes no README.md do projeto.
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
#include <Update.h>
#include <mbedtls/sha256.h>
#if __has_include(<esp_ota_ops.h>)
#include <esp_ota_ops.h>
#define HAVE_ESP_OTA_OPS 1
#endif

#include "config.h"

#if __has_include("secrets.h")
#include "secrets.h"
#else
#error "Crie secrets.h a partir de secrets.example.h"
#endif

#define FIRMWARE_VERSION "1.3.1"

#ifndef MQTT_TOPIC_PREFIX
#define MQTT_TOPIC_PREFIX "esp32-clima"
#endif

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
};

struct Command {
  uint8_t type;  // 1=status, 2=interval, 3=display (value 1=on, 0=off), 4=ota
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
static bool wifiWasConnected = false;
static bool mqttEverConnected = false;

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
static volatile int otaProgress = 0;  // 0..100 durante o download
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
  if (xSemaphoreTake(readingMutex, pdMS_TO_TICKS(100)) == pdTRUE) {
    r = latest;
    xSemaphoreGive(readingMutex);
  }

  if (xSemaphoreTake(i2cMutex, pdMS_TO_TICKS(500)) != pdTRUE) return;
  if (!r.sensorOk) {
    uint8_t address = 0;
    if (!beginSensorLocked(&address)) {
      xSemaphoreGive(i2cMutex);
      storeSensorPresence(false, 0);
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
  r.epoch = timeValid() ? time(nullptr) : 0;
  r.sensorOk = validReading(r);
  if (r.sensorOk) r.readAtMs = millis();

  if (xSemaphoreTake(readingMutex, pdMS_TO_TICKS(100)) == pdTRUE) {
    r.sequence = latest.sequence + 1;
    latest = r;
    xSemaphoreGive(readingMutex);
  }

  if (r.sensorOk) {
    Serial.printf("[BME280] %.2f C | %.1f %%UR | %.2f hPa | alt %.1f m\n",
                  r.temperatureC, r.humidityPct, r.pressureHpa, r.altitudeM);
  } else {
    sensorErrors++;
    Serial.println("[BME280] leitura invalida");
  }
}

static bool timeValid() { return time(nullptr) > 1700000000; }

// Wi-Fi e NTP nao bloqueantes: a tarefa MQTT nunca fica presa
// esperando conexao ou relogio; ela apenas dispara as tentativas
// e segue o ciclo.
static void serviceWifi() {
  static bool beginIssued = false;
  static uint32_t lastAttemptMs = 0;
  if (WiFi.status() == WL_CONNECTED) {
    if (!wifiWasConnected) {
      if (beginIssued) wifiReconnects++;
      wifiWasConnected = true;
      Serial.printf("[WiFi] conectado, IP %s, RSSI %d dBm\n",
                    WiFi.localIP().toString().c_str(), WiFi.RSSI());
    }
    return;
  }
  wifiWasConnected = false;
  if (!beginIssued || millis() - lastAttemptMs >= 10000) {
    lastAttemptMs = millis();
    beginIssued = true;
    WiFi.mode(WIFI_STA);
    WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
    Serial.printf("[WiFi] tentativa de conexao em %s\n", WIFI_SSID);
  }
}

static void serviceTime() {
  static bool configIssued = false;
  static uint32_t lastConfigMs = 0;
  if (WiFi.status() != WL_CONNECTED) return;
  uint32_t now = millis();
  // Primeira vez, relogio invalido (tenta a cada 60 s) ou
  // re-sincronizacao periodica a cada 6 h. configTime so
  // dispara o SNTP; nao bloqueia nem derruba o MQTT conectado.
  bool due = !configIssued ||
             (!timeValid() && now - lastConfigMs >= 60000) ||
             (now - lastConfigMs >= 6UL * 60UL * 60UL * 1000UL);
  if (!due) return;
  // Epoch e UTC; o painel converte o fuso. Sem offset fixo gravado.
  configTime(0, 0, "pool.ntp.org", "time.nist.gov");
  configIssued = true;
  lastConfigMs = now;
  Serial.println("[NTP] sincronizacao solicitada (nao bloqueante)");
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
  } else if (otaState == 1) {
    snprintf(otaJson, sizeof(otaJson), ",\"ota\":\"downloading\",\"ota_progress\":%d",
             otaProgress);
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

  char json[1024];
  int jsonLen = 0;
  if (validReading(r)) {
    jsonLen = snprintf(json, sizeof(json),
      "{\"sensor\":\"BME280\",\"sensor_ok\":true,\"i2c_address\":\"0x%02X\","
      "\"temperature_c\":%.2f,\"humidity_pct\":%.1f,\"pressure_hpa\":%.2f,"
      "\"altitude_m\":%.1f,\"interval_s\":%lu,\"sequence\":%lu,"
      "\"epoch\":%ld,\"rssi_dbm\":%d,\"uptime_s\":%lu,\"heap_free\":%u,\"chip_temp_c\":%.1f,\"reset_reason\":\"%s\",\"mqtt_reconnects\":%lu,\"wifi_reconnects\":%lu,\"sensor_errors\":%lu,\"wifi_channel\":%d,\"ip\":\"%s\",\"firmware\":\"%s\",\"time_valid\":%s,\"health\":\"%s\",\"reading_age_s\":%lu,\"display_on\":%s%s}",
      r.i2cAddress, r.temperatureC, r.humidityPct, r.pressureHpa,
      r.altitudeM, (unsigned long)publishIntervalS,
      (unsigned long)r.sequence, (long)r.epoch, WiFi.RSSI(),
      (unsigned long)(millis() / 1000), (unsigned)ESP.getFreeHeap(), temperatureRead(), resetReasonText(), (unsigned long)mqttReconnects, (unsigned long)wifiReconnects, (unsigned long)sensorErrors, WiFi.channel(), WiFi.localIP().toString().c_str(), FIRMWARE_VERSION, timeValid() ? "true" : "false", health, (unsigned long)readingAgeS, displayOn ? "true" : "false", otaJson);
  } else {
    jsonLen = snprintf(json, sizeof(json),
      "{\"sensor\":\"BME280\",\"sensor_ok\":false,"
      "\"interval_s\":%lu,\"sequence\":%lu,\"epoch\":%ld,"
      "\"rssi_dbm\":%d,\"uptime_s\":%lu,\"heap_free\":%u,\"chip_temp_c\":%.1f,\"reset_reason\":\"%s\",\"mqtt_reconnects\":%lu,\"wifi_reconnects\":%lu,\"sensor_errors\":%lu,\"wifi_channel\":%d,\"ip\":\"%s\",\"firmware\":\"%s\",\"time_valid\":%s,\"health\":\"degraded\",\"reading_age_s\":%lu,\"display_on\":%s%s}",
      (unsigned long)publishIntervalS, (unsigned long)r.sequence,
      (long)time(nullptr), WiFi.RSSI(),
      (unsigned long)(millis() / 1000), (unsigned)ESP.getFreeHeap(), temperatureRead(), resetReasonText(), (unsigned long)mqttReconnects, (unsigned long)wifiReconnects, (unsigned long)sensorErrors, WiFi.channel(), WiFi.localIP().toString().c_str(), FIRMWARE_VERSION, timeValid() ? "true" : "false", (unsigned long)readingAgeS, displayOn ? "true" : "false", otaJson);
  }

  if (jsonLen <= 0 || jsonLen >= (int)sizeof(json)) {
    Serial.println("[MQTT] JSON excedeu o buffer; nao publicado");
    return false;
  }
  bool ok = mqtt.publish(stateTopic, json, true);
  if (ok) ledFlashBlue();
  Serial.printf("[MQTT] state %s: %s\n", ok ? "publicado" : "FALHOU", json);
  return ok;
}

static bool connectMqtt() {
  if (mqtt.connected()) return true;
  if (WiFi.status() != WL_CONNECTED || !timeValid()) return false;

  Serial.printf("[MQTT] conectando em %s:%d como %s\n",
                MQTT_HOST, MQTT_PORT, clientId);
  bool ok = mqtt.connect(
    clientId, MQTT_USERNAME, MQTT_PASSWORD,
    availabilityTopic, 1, true, "offline", true
  );
  if (!ok) {
    Serial.printf("[MQTT] falhou, estado=%d, heap=%u\n",
                  mqtt.state(), (unsigned)ESP.getFreeHeap());
    return false;
  }
  if (mqttEverConnected) mqttReconnects++;
  mqttEverConnected = true;
  mqttOnline = true;
  mqtt.publish(availabilityTopic, "online", true);
  mqtt.subscribe(cmdTopic, 1);
  forcePublish = true;
  Serial.println("[MQTT] conectado");
  return true;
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
  uint32_t lastAttemptMs = 0;

  for (;;) {
    serviceWifi();
    serviceTime();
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
    }

    if (!mqtt.connected()) {
      mqttOnline = false;
      serviceRollback(false);  // quebra a continuidade dos 5 min
      if (millis() - lastAttemptMs >= 5000) {
        lastAttemptMs = millis();
        connectMqtt();
      }
    } else {
      mqtt.loop();
      uint32_t intervalMs = publishIntervalS * 1000UL;
      if (forcePublish || millis() - lastPublishMs >= intervalMs) {
        bool published = publishState();
        serviceRollback(published);
        if (published) {
          lastPublishMs = millis();
          forcePublish = false;
        }
      }
    }
    vTaskDelay(pdMS_TO_TICKS(50));
  }
}

// Display OLED: tarefa propria, atualiza 1x por segundo somente
// quando algo mudou. Nunca bloqueia MQTT/Wi-Fi; o desenho passa
// pelo mutex do I2C. Sem display, tenta de novo a cada 10 s e a
// estacao segue funcionando normalmente.
static bool beginOledLocked() {
  const uint8_t addresses[] = {OLED_I2C_ADDRESS, 0x3D};
  for (uint8_t address : addresses) {
    Wire.beginTransmission(address);
    if (Wire.endTransmission() != 0) continue;
    if (oled.begin(SSD1306_SWITCHCAPVCC, address)) {
      oledOk = true;
      oled.clearDisplay();
      oled.setTextColor(SSD1306_WHITE);
      oled.setTextSize(1);
      oled.setCursor(0, 0);
      oled.println("CLIMA v" FIRMWARE_VERSION);
      oled.println("iniciando...");
      oled.display();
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
  oled.printf("%d%%", progress);
  oled.display();
}

static void displayTask(void *parameter) {
  (void)parameter;
  uint32_t lastSequence = UINT32_MAX;
  int lastState = -1;
  uint32_t lastOledTryMs = 0;
  bool oledPowered = true;

  for (;;) {
    // Durante o OTA a tela acende para mostrar o progresso, mesmo
    // se estava desligada por comando; ao terminar, volta ao
    // estado pedido (displayOn continua valendo).
    if (!displayOn && otaState != 1) {
      if (oledOk && oledPowered) {
        if (xSemaphoreTake(i2cMutex, pdMS_TO_TICKS(500)) == pdTRUE) {
          oled.ssd1306_command(SSD1306_DISPLAYOFF);
          oledPowered = false;
          xSemaphoreGive(i2cMutex);
        }
      }
      vTaskDelay(pdMS_TO_TICKS(500));
      continue;
    }
    if (oledOk && !oledPowered) {
      if (xSemaphoreTake(i2cMutex, pdMS_TO_TICKS(500)) == pdTRUE) {
        oled.ssd1306_command(SSD1306_DISPLAYON);
        oledPowered = true;
        xSemaphoreGive(i2cMutex);
      }
      lastSequence = UINT32_MAX;  // forca redesenho ao religar
      lastState = -1;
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
      }
      vTaskDelay(pdMS_TO_TICKS(1000));
      continue;
    }

    Reading r;
    if (xSemaphoreTake(readingMutex, pdMS_TO_TICKS(100)) == pdTRUE) {
      r = latest;
      xSemaphoreGive(readingMutex);
    }
    bool wifiOk = (WiFi.status() == WL_CONNECTED);
    int state = (wifiOk ? 2 : 0) | (mqttOnline ? 1 : 0);
    if (otaState == 1) state = 1000 + otaProgress;  // redesenha a cada %
    if (r.sequence != lastSequence || state != lastState) {
      lastSequence = r.sequence;
      lastState = state;
      if (xSemaphoreTake(i2cMutex, pdMS_TO_TICKS(500)) == pdTRUE) {
        if (otaState == 1) {
          drawOtaLocked(otaProgress);
        } else {
          drawOledLocked(r, wifiOk, mqttOnline);
        }
        xSemaphoreGive(i2cMutex);
      }
    }
    vTaskDelay(pdMS_TO_TICKS(1000));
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

// url/sha256 sao copias locais feitas pelo loop() sob otaMutex:
// nenhum comando novo altera o que esta em download.
static void performOta(const char *url, const char *sha256) {
  uint32_t otaStartMs = millis();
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
  int total = http.getSize();
  if (total <= 0) {
    http.end();
    otaFail("sem content-length", false);
    return;
  }
#ifdef HAVE_ESP_OTA_OPS
  const esp_partition_t *next = esp_ota_get_next_update_partition(nullptr);
  if (!next) {
    http.end();
    otaFail("sem particao ota", false);
    return;
  }
  if ((size_t)total > next->size) {
    Serial.printf("[OTA] .bin de %d bytes maior que a particao %s (%lu bytes)\n",
                  total, next->label, (unsigned long)next->size);
    http.end();
    otaFail("bin maior que a particao", false);
    return;
  }
#endif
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
  if (!Update.begin((size_t)total)) {
    Serial.print("[OTA] Update.begin falhou: ");
    Serial.println(Update.errorString());
    http.end();
    otaFail("update begin falhou", false);
    return;
  }

  mbedtls_sha256_context sha;
  mbedtls_sha256_init(&sha);
  mbedtls_sha256_starts_ret(&sha, 0);  // 0 = SHA-256

  static uint8_t buffer[4096];
  WiFiClient *stream = http.getStreamPtr();
  int written = 0;
  int lastLoggedPercent = -1;
  uint32_t lastDataMs = millis();
  bool writeFailed = false;

  bool deadlineExceeded = false;
  while (written < total) {
    if (millis() - otaStartMs > OTA_DEADLINE_MS) {
      deadlineExceeded = true;
      break;
    }
    uint32_t heapNow = ESP.getFreeHeap();
    if (heapNow < otaHeapMin) otaHeapMin = heapNow;
    size_t available = stream->available();
    if (available == 0) {
      if (!http.connected() || millis() - lastDataMs > 15000) break;
      vTaskDelay(pdMS_TO_TICKS(10));  // cede a CPU, alimenta o watchdog
      continue;
    }
    size_t toRead = available > sizeof(buffer) ? sizeof(buffer) : available;
    if (toRead > (size_t)(total - written)) toRead = (size_t)(total - written);
    int got = stream->readBytes(buffer, toRead);
    if (got <= 0) {
      if (millis() - lastDataMs > 15000) break;
      vTaskDelay(pdMS_TO_TICKS(10));
      continue;
    }
    lastDataMs = millis();
    mbedtls_sha256_update_ret(&sha, buffer, (size_t)got);
    if (Update.write(buffer, (size_t)got) != (size_t)got) {
      Serial.print("[OTA] escrita falhou: ");
      Serial.println(Update.errorString());
      writeFailed = true;
      break;
    }
    written += got;
    int percent = (int)((int64_t)written * 100 / total);
    otaProgress = percent;
    if (percent != lastLoggedPercent && percent % 5 == 0) {
      lastLoggedPercent = percent;
      forcePublish = true;  // tarefa MQTT publica o progresso
      Serial.printf("[OTA] %d%% (%d/%d bytes)\n", percent, written, total);
    }
    vTaskDelay(pdMS_TO_TICKS(1));
  }
  http.end();

  uint8_t digest[32];
  mbedtls_sha256_finish_ret(&sha, digest);
  mbedtls_sha256_free(&sha);

  Serial.printf("[OTA] heap minimo no download: %lu bytes\n",
                (unsigned long)otaHeapMin);
  if (deadlineExceeded) {
    otaFail("prazo ota excedido (5 min)", true);
    return;
  }
  if (writeFailed) {
    otaFail("escrita na flash falhou", true);
    return;
  }
  if (written != total) {
    Serial.printf("[OTA] download incompleto: %d de %d bytes\n", written, total);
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
  commandQueue = xQueueCreate(8, sizeof(Command));
  if (!readingMutex || !i2cMutex || !otaMutex || !commandQueue) {
    Serial.println("[FATAL] falha ao criar recursos FreeRTOS; reiniciando");
    delay(1000);
    ESP.restart();
  }

  snprintf(cmdTopic, sizeof(cmdTopic), "%s/cmd", MQTT_TOPIC_PREFIX);
  snprintf(stateTopic, sizeof(stateTopic), "%s/state", MQTT_TOPIC_PREFIX);
  snprintf(availabilityTopic, sizeof(availabilityTopic),
           "%s/availability", MQTT_TOPIC_PREFIX);

  uint64_t mac = ESP.getEfuseMac();
  snprintf(clientId, sizeof(clientId), "esp32-clima-%04X%08X",
           (unsigned)(mac >> 32), (unsigned)mac);

  beginSensor();
  readSensor();
  Wire.begin(BME280_SDA_PIN, BME280_SCL_PIN);
  if (xSemaphoreTake(i2cMutex, pdMS_TO_TICKS(500)) == pdTRUE) {
    if (!beginOledLocked()) {
      Serial.println("[OLED] nao encontrado em 0x3C/0x3D; estacao segue sem display");
    }
    xSemaphoreGive(i2cMutex);
  }

  tlsClient.setCACert(MQTT_ROOT_CA);
  mqtt.setServer(MQTT_HOST, MQTT_PORT);
  mqtt.setCallback(mqttCallback);
  mqtt.setKeepAlive(30);
  mqtt.setSocketTimeout(10);
  mqtt.setBufferSize(1024);

  BaseType_t ledOk = xTaskCreatePinnedToCore(ledTask, "ledTask", 2048, nullptr, 1, nullptr, 1);
  BaseType_t mqttOk = xTaskCreatePinnedToCore(mqttTask, "mqttTask", 12288, nullptr, 2, nullptr, 0);
  BaseType_t displayOk = xTaskCreatePinnedToCore(displayTask, "displayTask", 4096, nullptr, 1, nullptr, 1);
  if (ledOk != pdPASS || mqttOk != pdPASS || displayOk != pdPASS) {
    Serial.println("[FATAL] falha ao criar tarefa FreeRTOS; reiniciando");
    delay(1000);
    ESP.restart();
  }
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
  readSensor();
  vTaskDelay(pdMS_TO_TICKS(2000));
}
