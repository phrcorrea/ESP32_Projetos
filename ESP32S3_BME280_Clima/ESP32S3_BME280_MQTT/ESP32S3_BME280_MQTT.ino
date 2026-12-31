/*
  ESP32-S3 + BME280 + OLED SSD1306 + MQTT/TLS - v1.2.1

  Estacao de clima: le temperatura, umidade e pressao barometrica
  do BME280 por I2C e publica o estado retido via MQTT/TLS para
  o Painel do Clima ler remotamente.

  Topicos:
    esp32-clima/state         JSON retido (leitura + saude da placa)
    esp32-clima/availability  online/offline retido (Last Will)
    esp32-clima/cmd           comandos, nunca retidos:
                              status | interval=5..3600 | display=on | display=off

  Display OLED SSD1306 0,96" 128x64 (opcional), no mesmo
  barramento I2C do BME280 (0x3C, com busca em 0x3D): mostra
  temperatura, umidade, pressao e estado Wi-Fi/MQTT. Se o
  display nao estiver ligado, a estacao funciona normalmente.

  LED RGB de diagnostico (~10% de intensidade):
    vermelho piscando = sem Wi-Fi
    verde duas vezes  = conectou no Wi-Fi
    flash azul        = leitura publicada no MQTT

  Bibliotecas no Arduino IDE:
    - Adafruit BME280 Library
    - Adafruit Unified Sensor (dependencia)
    - Adafruit SSD1306
    - Adafruit GFX Library (dependencia)
    - PubSubClient (Nick O'Leary)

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

#include "config.h"

#if __has_include("secrets.h")
#include "secrets.h"
#else
#error "Crie secrets.h a partir de secrets.example.h"
#endif

#define FIRMWARE_VERSION "1.2.1"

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
};

struct Command {
  uint8_t type;  // 1=status, 2=interval, 3=display (value 1=on, 0=off)
  int value;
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

static bool beginSensorLocked() {
  Wire.begin(BME280_SDA_PIN, BME280_SCL_PIN);
  const uint8_t addresses[] = {0x76, 0x77};
  for (uint8_t address : addresses) {
    if (bme.begin(address, &Wire)) {
      latest.i2cAddress = address;
      latest.sensorOk = true;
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
  latest.sensorOk = false;
  Serial.println("[BME280] NAO encontrado em 0x76/0x77; confira fios, 3V3 e pinos");
  return false;
}

static bool beginSensor() {
  if (xSemaphoreTake(i2cMutex, pdMS_TO_TICKS(500)) != pdTRUE) return false;
  bool ok = beginSensorLocked();
  xSemaphoreGive(i2cMutex);
  return ok;
}

static void readSensor() {
  if (xSemaphoreTake(i2cMutex, pdMS_TO_TICKS(500)) != pdTRUE) return;
  if (!latest.sensorOk && !beginSensorLocked()) {
    xSemaphoreGive(i2cMutex);
    return;
  }

  Reading r = latest;
  r.temperatureC = bme.readTemperature();
  r.humidityPct = bme.readHumidity();
  r.pressureHpa = bme.readPressure() / 100.0f;
  r.altitudeM = bme.readAltitude(SEA_LEVEL_PRESSURE_HPA);
  xSemaphoreGive(i2cMutex);
  r.epoch = timeValid() ? time(nullptr) : 0;
  r.sensorOk = validReading(r);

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
  if (WiFi.status() != WL_CONNECTED || timeValid() || configIssued) return;
  // Epoch e UTC; o painel converte o fuso. Sem offset fixo gravado.
  configTime(0, 0, "pool.ntp.org", "time.nist.gov");
  configIssued = true;
  Serial.println("[NTP] sincronizacao solicitada (nao bloqueante)");
}

static void mqttCallback(char *topic, uint8_t *payload, unsigned int length) {
  (void)topic;
  if (length == 0 || length >= 48) return;
  char text[48];
  memcpy(text, payload, length);
  text[length] = '\0';

  Command cmd{0, 0};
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
  } else {
    return;
  }
  xQueueSend(commandQueue, &cmd, 0);
}

static bool publishState() {
  Reading r;
  if (xSemaphoreTake(readingMutex, pdMS_TO_TICKS(100)) != pdTRUE) return false;
  r = latest;
  xSemaphoreGive(readingMutex);

  char json[1024];
  int jsonLen = 0;
  if (validReading(r)) {
    jsonLen = snprintf(json, sizeof(json),
      "{\"sensor\":\"BME280\",\"sensor_ok\":true,\"i2c_address\":\"0x%02X\","
      "\"temperature_c\":%.2f,\"humidity_pct\":%.1f,\"pressure_hpa\":%.2f,"
      "\"altitude_m\":%.1f,\"interval_s\":%lu,\"sequence\":%lu,"
      "\"epoch\":%ld,\"rssi_dbm\":%d,\"uptime_s\":%lu,\"heap_free\":%u,\"chip_temp_c\":%.1f,\"reset_reason\":\"%s\",\"mqtt_reconnects\":%lu,\"wifi_reconnects\":%lu,\"sensor_errors\":%lu,\"wifi_channel\":%d,\"ip\":\"%s\",\"firmware\":\"%s\",\"time_valid\":%s,\"health\":\"%s\",\"display_on\":%s}",
      r.i2cAddress, r.temperatureC, r.humidityPct, r.pressureHpa,
      r.altitudeM, (unsigned long)publishIntervalS,
      (unsigned long)r.sequence, (long)r.epoch, WiFi.RSSI(),
      (unsigned long)(millis() / 1000), (unsigned)ESP.getFreeHeap(), temperatureRead(), resetReasonText(), (unsigned long)mqttReconnects, (unsigned long)wifiReconnects, (unsigned long)sensorErrors, WiFi.channel(), WiFi.localIP().toString().c_str(), FIRMWARE_VERSION, timeValid() ? "true" : "false", timeValid() ? "healthy" : "time_unsynced", displayOn ? "true" : "false");
  } else {
    jsonLen = snprintf(json, sizeof(json),
      "{\"sensor\":\"BME280\",\"sensor_ok\":false,"
      "\"interval_s\":%lu,\"sequence\":%lu,\"epoch\":%ld,"
      "\"rssi_dbm\":%d,\"uptime_s\":%lu,\"heap_free\":%u,\"chip_temp_c\":%.1f,\"reset_reason\":\"%s\",\"mqtt_reconnects\":%lu,\"wifi_reconnects\":%lu,\"sensor_errors\":%lu,\"wifi_channel\":%d,\"ip\":\"%s\",\"firmware\":\"%s\",\"time_valid\":%s,\"health\":\"degraded\",\"display_on\":%s}",
      (unsigned long)publishIntervalS, (unsigned long)r.sequence,
      (long)time(nullptr), WiFi.RSSI(),
      (unsigned long)(millis() / 1000), (unsigned)ESP.getFreeHeap(), temperatureRead(), resetReasonText(), (unsigned long)mqttReconnects, (unsigned long)wifiReconnects, (unsigned long)sensorErrors, WiFi.channel(), WiFi.localIP().toString().c_str(), FIRMWARE_VERSION, timeValid() ? "true" : "false", displayOn ? "true" : "false");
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
      }
    }

    if (!mqtt.connected()) {
      mqttOnline = false;
      if (millis() - lastAttemptMs >= 5000) {
        lastAttemptMs = millis();
        connectMqtt();
      }
    } else {
      mqtt.loop();
      uint32_t intervalMs = publishIntervalS * 1000UL;
      if (forcePublish || millis() - lastPublishMs >= intervalMs) {
        if (publishState()) {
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

static void displayTask(void *parameter) {
  (void)parameter;
  uint32_t lastSequence = UINT32_MAX;
  int lastState = -1;
  uint32_t lastOledTryMs = 0;
  bool oledPowered = true;

  for (;;) {
    if (!displayOn) {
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
    if (r.sequence != lastSequence || state != lastState) {
      lastSequence = r.sequence;
      lastState = state;
      if (xSemaphoreTake(i2cMutex, pdMS_TO_TICKS(500)) == pdTRUE) {
        drawOledLocked(r, wifiOk, mqttOnline);
        xSemaphoreGive(i2cMutex);
      }
    }
    vTaskDelay(pdMS_TO_TICKS(1000));
  }
}

void setup() {
  Serial.begin(115200);
  delay(500);
  Serial.println("\nESP32-S3 + BME280 + MQTT/TLS v" FIRMWARE_VERSION);

  readingMutex = xSemaphoreCreateMutex();
  i2cMutex = xSemaphoreCreateMutex();
  commandQueue = xQueueCreate(8, sizeof(Command));
  if (!readingMutex || !i2cMutex || !commandQueue) {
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
  readSensor();
  vTaskDelay(pdMS_TO_TICKS(2000));
}
