/*
  Amora Voz ESP32S3 v0.1.1 - Etapa 1: gravar e tocar de volta
  ============================================================
  Placa: ES3C28P (ESP32-S3 N16R8, tela ILI9341 320x240, touch FT6336G,
         codec ES8311, microfone MEMS analogico, amplificador FM8002E).

  Objetivo desta etapa (a menor prova completa, sem rede):
    tocar na tela -> gravar 5 s pelo microfone -> tocar de volta no
    alto-falante. Nada sai da placa: sem Wi-Fi, sem servidor, sem MQTT.
    O audio fica so num buffer em PSRAM e some no reset/nova gravacao.

  Reaproveitado do radio v1.5.4 (provado na placa):
    pinagem, inicializacao do ES8311 (DAC), I2S 44,1 kHz 16 bits,
    tela/touch e o mapeamento de coordenadas do FT6336G.
  Novo nesta etapa:
    entrada do microfone: I2S DIN no GPIO6 (pinagem do fabricante da
    ES3C28P: I2S_DO=IO8 saida, I2S_DI=IO6 entrada) e os registradores
    do ADC do ES8311 (0x14/0x15/0x16/0x17).

  Como o canal do ADC (esquerdo/direito) nao foi provado ainda, a
  gravacao guarda os dois canais, mede pico/RMS de cada um, escolhe o
  mais forte para tocar e imprime os numeros no Serial. Assim a prova
  nao depende de chute: se um canal vier mudo, o Serial mostra.

  Bibliotecas (as mesmas do radio, ja instaladas):
    Adafruit GFX Library, Adafruit ILI9341 (e a dependencia Adafruit
    BusIO). Wire, SPI e driver/i2s.h vem do pacote esp32.
  Arduino IDE:
    Placa ESP32S3 Dev Module; pacote esp32 3.3.x (na 4.0.0 o
    driver/i2s.h legado foi removido); PSRAM: OPI PSRAM;
    USB CDC On Boot: Enabled; Flash Size: 16MB.

  Comandos no Monitor Serial (115200): g = gravar, p = tocar de novo,
  s = status. Botao BOOT tambem grava, se o touch falhar.
*/

#include <Wire.h>
#include <SPI.h>
#include <Adafruit_GFX.h>
#include <Adafruit_ILI9341.h>
#include <driver/i2s.h>
#include <math.h>
#include <string.h>

static const char *FW_VERSION = "0.1.1";

// ---------------- Pinagem (radio v1.5.4 + DIN do fabricante) ----------------
#define I2S_PORT        I2S_NUM_0
#define I2S_MCLK        4
#define I2S_BCLK        5
#define I2S_DIN         6   // ES8311 ASDOUT (microfone) -> ESP32
#define I2S_LRC         7
#define I2S_DOUT        8   // ESP32 -> ES8311 DSDIN (alto-falante)
#define ES8311_ADDR     0x18
#define I2C_SDA         16
#define I2C_SCL         15
#define AMP_ENABLE_PIN  1   // LOW habilita o FM8002E; HIGH desliga
#define BOOT_BUTTON_PIN 0

#define LCD_CS   10
#define LCD_DC   46
#define LCD_SCK  12
#define LCD_MOSI 11
#define LCD_MISO 13
#define LCD_BL   45
#define TOUCH_ADDR 0x38
#define TOUCH_RST  18
#define TOUCH_INT  17

// ---------------- Audio ----------------
static const int SAMPLE_RATE = 44100;          // mesmo clock provado no radio
static const int RECORD_SECONDS = 5;
static const size_t RECORD_FRAMES = (size_t)SAMPLE_RATE * RECORD_SECONDS;
static const size_t SKIP_FRAMES = SAMPLE_RATE / 10;  // 100 ms iniciais fora
static const int CHUNK_FRAMES = 512;

static int16_t *recordBuffer = NULL;  // interleaved L,R em PSRAM
static size_t recordedFrames = 0;
static bool hasRecording = false;
static bool systemOk = false;
static bool touchReady = false;

static int chosenChannel = 0;         // 0 = esquerdo, 1 = direito
static int peakLeft = 0, peakRight = 0;
static int rmsLeft = 0, rmsRight = 0;
static int clippedSamples = 0;
static float playbackGain = 1.0f;

static int16_t chunk[CHUNK_FRAMES * 2];

Adafruit_ILI9341 tft(&SPI, LCD_DC, LCD_CS, -1);

// Declaracoes antecipadas: nao depender dos prototipos automaticos do IDE.
bool codecWrite(uint8_t reg, uint8_t value);
int codecRead(uint8_t reg);
bool codecInit();
bool i2sInit();
bool readTouch(int &x, int &y);
void drawText(int x, int y, const char *text, uint16_t color, int size);
void drawCentered(int y, const char *text, uint16_t color, int size);
void drawIdle(const char *message);
void drawError(const char *line1, const char *line2);
void analyzeRecording();
bool recordOnce();
bool playOnce();
void printStatus();

// ---------------- ES8311 ----------------
bool codecWrite(uint8_t reg, uint8_t value) {
  Wire.beginTransmission(ES8311_ADDR);
  Wire.write(reg);
  Wire.write(value);
  return Wire.endTransmission() == 0;
}

int codecRead(uint8_t reg) {
  Wire.beginTransmission(ES8311_ADDR);
  Wire.write(reg);
  if (Wire.endTransmission(false) != 0) return -1;
  if (Wire.requestFrom((uint8_t)ES8311_ADDR, (uint8_t)1) != 1) return -1;
  return Wire.read();
}

bool codecInit() {
  pinMode(AMP_ENABLE_PIN, OUTPUT);
  digitalWrite(AMP_ENABLE_PIN, HIGH);  // amplificador desligado na partida

  Wire.beginTransmission(ES8311_ADDR);
  if (Wire.endTransmission() != 0) {
    Serial.println("[ES8311] Codec nao encontrado no I2C 0x18");
    return false;
  }
  int chipId = codecRead(0xFD);
  Serial.printf("[ES8311] Chip ID reg 0xFD = 0x%02X (esperado 0x83)\n",
                chipId < 0 ? 0 : chipId);
  if (chipId != 0x83) {
    Serial.println("[ES8311] Chip ID inesperado; abortando inicializacao");
    return false;
  }

  int failures = 0;
  // Base analogica da sequencia de referencia do ES8311 (esp_codec_dev):
  // sem ela, partes do caminho analogico podem ficar desligadas.
  failures += !codecWrite(0x0B, 0x00);
  failures += !codecWrite(0x0C, 0x00);
  failures += !codecWrite(0x10, 0x1F);
  failures += !codecWrite(0x11, 0x7F);
  failures += !codecWrite(0x1B, 0x0A);
  failures += !codecWrite(0x45, 0x00);
  // Sequencia do radio v1.5.4 (DAC provado) + ADC do microfone.
  failures += !codecWrite(0x00, 0x1F); delay(20);
  failures += !codecWrite(0x00, 0x00);
  failures += !codecWrite(0x00, 0x80);
  failures += !codecWrite(0x01, 0x3F);  // clocks do ADC/DAC a partir do MCLK
  failures += !codecWrite(0x02, 0x00);
  failures += !codecWrite(0x03, 0x10);
  failures += !codecWrite(0x04, 0x10);
  failures += !codecWrite(0x05, 0x00);
  failures += !codecWrite(0x06, 0x07);  // MCLK 256Fs / BCLK 32Fs
  failures += !codecWrite(0x07, 0x00);
  failures += !codecWrite(0x08, 0xFF);
  failures += !codecWrite(0x09, 0x0C);  // SDP entrada: I2S, 16 bits
  failures += !codecWrite(0x0A, 0x0C);  // SDP saida: I2S, 16 bits
  failures += !codecWrite(0x0D, 0x01);  // liga circuito analogico
  failures += !codecWrite(0x0E, 0x02);  // liga PGA analogico e modulador ADC
  failures += !codecWrite(0x12, 0x00);  // liga DAC
  failures += !codecWrite(0x13, 0x10);
  // --- Microfone (novo nesta etapa) ---
  failures += !codecWrite(0x14, 0x1A);  // Mic1p-Mic1n, PGA +30 dB
  failures += !codecWrite(0x15, 0x40);  // rampa suave do volume do ADC
  failures += !codecWrite(0x16, 0x04);  // escala do ADC +24 dB (padrao)
  failures += !codecWrite(0x17, 0xC8);  // volume do ADC +4,5 dB
  failures += !codecWrite(0x1C, 0x6A);  // bypass do EQ do ADC, cancela DC
  // --- Saida (igual ao radio) ---
  failures += !codecWrite(0x31, 0x00);  // DAC sem mute
  failures += !codecWrite(0x32, 0xC0);  // volume do DAC igual ao radio
  failures += !codecWrite(0x37, 0x08);

  if (failures > 0) {
    Serial.printf("[ES8311] %d escritas I2C falharam\n", failures);
    return false;
  }
  Serial.println("[ES8311] Codec inicializado (DAC + ADC do microfone)");
  return true;
}

// ---------------- I2S full-duplex ----------------
bool i2sInit() {
  i2s_config_t config = {};
  config.mode = (i2s_mode_t)(I2S_MODE_MASTER | I2S_MODE_TX | I2S_MODE_RX);
  config.sample_rate = SAMPLE_RATE;
  config.bits_per_sample = I2S_BITS_PER_SAMPLE_16BIT;
  config.channel_format = I2S_CHANNEL_FMT_RIGHT_LEFT;
  config.communication_format = I2S_COMM_FORMAT_STAND_I2S;
  config.intr_alloc_flags = ESP_INTR_FLAG_LEVEL1;
  config.dma_buf_count = 8;
  config.dma_buf_len = 512;
  config.use_apll = false;
  config.tx_desc_auto_clear = true;
  config.fixed_mclk = 0;

  esp_err_t err = i2s_driver_install(I2S_PORT, &config, 0, NULL);
  if (err != ESP_OK) {
    Serial.printf("[I2S] Erro instalando driver: %d\n", (int)err);
    return false;
  }

  i2s_pin_config_t pins = {};
  pins.mck_io_num = I2S_MCLK;
  pins.bck_io_num = I2S_BCLK;
  pins.ws_io_num = I2S_LRC;
  pins.data_out_num = I2S_DOUT;
  pins.data_in_num = I2S_DIN;
  err = i2s_set_pin(I2S_PORT, &pins);
  if (err != ESP_OK) {
    Serial.printf("[I2S] Erro configurando pinos: %d\n", (int)err);
    return false;
  }
  i2s_zero_dma_buffer(I2S_PORT);
  Serial.printf("[I2S] Full-duplex %d Hz, MCLK=%d BCLK=%d DIN=%d LRC=%d DOUT=%d\n",
                SAMPLE_RATE, I2S_MCLK, I2S_BCLK, I2S_DIN, I2S_LRC, I2S_DOUT);
  return true;
}

// ---------------- Tela e touch (iguais ao radio) ----------------
void drawText(int x, int y, const char *text, uint16_t color, int size) {
  tft.setTextSize(size);
  tft.setTextColor(color);
  tft.setCursor(x, y);
  tft.print(text);
}

void drawCentered(int y, const char *text, uint16_t color, int size) {
  int width = (int)strlen(text) * 6 * size;
  drawText((320 - width) / 2, y, text, color, size);
}

void drawIdle(const char *message) {
  tft.fillScreen(ILI9341_BLACK);
  drawCentered(14, "AMORA VOZ", ILI9341_WHITE, 3);
  char line[40];
  snprintf(line, sizeof(line), "v%s - etapa 1: gravar e tocar", FW_VERSION);
  drawCentered(48, line, ILI9341_CYAN, 1);
  if (message != NULL && message[0] != '\0') {
    drawCentered(72, message, ILI9341_YELLOW, 2);
  }
  if (hasRecording) {
    char stats[48];
    snprintf(stats, sizeof(stats), "pico L=%d R=%d  canal %s",
             peakLeft, peakRight, chosenChannel == 0 ? "esq" : "dir");
    drawCentered(104, stats, ILI9341_WHITE, 1);
    tft.fillRoundRect(12, 140, 140, 72, 10, ILI9341_RED);
    drawText(32, 168, "GRAVAR", ILI9341_WHITE, 3);
    tft.fillRoundRect(168, 140, 140, 72, 10, ILI9341_DARKGREEN);
    drawText(196, 168, "TOCAR", ILI9341_WHITE, 3);
  } else {
    tft.fillRoundRect(40, 130, 240, 84, 12, ILI9341_RED);
    drawText(82, 160, "GRAVAR 5s", ILI9341_WHITE, 3);
  }
}

void drawError(const char *line1, const char *line2) {
  tft.fillScreen(ILI9341_BLACK);
  drawCentered(60, "ERRO", ILI9341_RED, 4);
  drawCentered(120, line1, ILI9341_WHITE, 2);
  drawCentered(150, line2, ILI9341_YELLOW, 1);
}

bool readTouch(int &x, int &y) {
  if (!touchReady) return false;
  Wire.beginTransmission(TOUCH_ADDR);
  Wire.write((uint8_t)0x02);
  if (Wire.endTransmission(false) != 0) return false;
  if (Wire.requestFrom((uint8_t)TOUCH_ADDR, (uint8_t)5) != 5) return false;
  const uint8_t touches = Wire.read() & 0x0F;
  const uint8_t xh = Wire.read(), xl = Wire.read();
  const uint8_t yh = Wire.read(), yl = Wire.read();
  if (touches == 0 || touches > 2) return false;
  int rawX = ((xh & 0x0F) << 8) | xl;
  int rawY = ((yh & 0x0F) << 8) | yl;
  if (rawX < 0 || rawX >= 240 || rawY < 0 || rawY >= 320) return false;
  // Mapeamento landscape validado no radio; nao inverter.
  x = constrain(rawY, 0, 319);
  y = constrain(239 - rawX, 0, 239);
  return true;
}

void initDisplay() {
  pinMode(LCD_BL, OUTPUT);
  digitalWrite(LCD_BL, LOW);
  SPI.begin(LCD_SCK, LCD_MISO, LCD_MOSI, LCD_CS);
  tft.begin(40000000);
  tft.setRotation(1);
  digitalWrite(LCD_BL, HIGH);
  pinMode(TOUCH_RST, OUTPUT);
  pinMode(TOUCH_INT, INPUT_PULLUP);
  digitalWrite(TOUCH_RST, LOW);
  delay(20);
  digitalWrite(TOUCH_RST, HIGH);
  delay(200);
  Wire.beginTransmission(TOUCH_ADDR);
  touchReady = Wire.endTransmission() == 0;
  Serial.printf("[LCD] ILI9341 pronto; FT6336: %s\n",
                touchReady ? "OK" : "nao detectado");
}

// Espera soltar o dedo (com teto), para o toque nao virar ruido na gravacao.
void waitTouchRelease() {
  int x, y;
  uint32_t start = millis();
  while (readTouch(x, y) && millis() - start < 1500) delay(10);
}

// ---------------- Gravacao e reproducao ----------------
void analyzeRecording() {
  // Media por canal primeiro: RMS sem DC, para offset nao vencer a voz.
  double meanL = 0, meanR = 0;
  size_t count = 0;
  for (size_t i = SKIP_FRAMES; i < recordedFrames; i++) {
    meanL += recordBuffer[i * 2];
    meanR += recordBuffer[i * 2 + 1];
    count++;
  }
  if (count) { meanL /= count; meanR /= count; }

  double sumL = 0, sumR = 0;
  int clippedL = 0, clippedR = 0;
  peakLeft = peakRight = 0;
  for (size_t i = SKIP_FRAMES; i < recordedFrames; i++) {
    int l = recordBuffer[i * 2];
    int r = recordBuffer[i * 2 + 1];
    int al = l < 0 ? -l : l;
    int ar = r < 0 ? -r : r;
    if (al > peakLeft) peakLeft = al;
    if (ar > peakRight) peakRight = ar;
    if (al >= 32760) clippedL++;
    if (ar >= 32760) clippedR++;
    double dl = l - meanL, dr = r - meanR;
    sumL += dl * dl;
    sumR += dr * dr;
  }
  rmsLeft = count ? (int)sqrt(sumL / count) : 0;
  rmsRight = count ? (int)sqrt(sumR / count) : 0;
  chosenChannel = rmsRight > rmsLeft ? 1 : 0;
  clippedSamples = chosenChannel ? clippedR : clippedL;
  int peak = chosenChannel == 0 ? peakLeft : peakRight;
  if (peak > 200) {
    playbackGain = 14000.0f / (float)peak;
    if (playbackGain > 4.0f) playbackGain = 4.0f;
    if (playbackGain < 0.25f) playbackGain = 0.25f;
  } else {
    playbackGain = 1.0f;
  }
  Serial.printf("[REC] pico L=%d R=%d | RMS L=%d R=%d | canal %s | "
                "amostras saturadas=%d | ganho de reproducao=%.2f\n",
                peakLeft, peakRight, rmsLeft, rmsRight,
                chosenChannel == 0 ? "esquerdo" : "direito",
                clippedSamples, playbackGain);
}

bool recordOnce() {
  if (!systemOk) return false;
  hasRecording = false;  // tentativa nova invalida a anterior na hora
  recordedFrames = 0;
  waitTouchRelease();

  tft.fillScreen(ILI9341_BLACK);
  drawCentered(60, "PREPARE-SE", ILI9341_YELLOW, 3);
  drawCentered(110, "fale quando aparecer GRAVANDO", ILI9341_WHITE, 1);
  delay(700);

  tft.fillScreen(ILI9341_BLACK);
  drawCentered(30, "GRAVANDO", ILI9341_RED, 4);
  drawCentered(84, "fale agora, a uns 25 cm", ILI9341_WHITE, 2);

  digitalWrite(AMP_ENABLE_PIN, HIGH);  // alto-falante mudo gravando
  i2s_zero_dma_buffer(I2S_PORT);

  // Descarta 150 ms para o ADC assentar depois do toque.
  size_t discardBytes = 0;
  uint32_t discardUntil = millis() + 150;
  while (millis() < discardUntil) {
    size_t got = 0;
    i2s_read(I2S_PORT, chunk, sizeof(chunk), &got, pdMS_TO_TICKS(50));
    discardBytes += got;
  }

  recordedFrames = 0;
  uint32_t started = millis();
  uint32_t lastDraw = 0;
  int emptyReads = 0;
  while (recordedFrames < RECORD_FRAMES) {
    size_t wantFrames = RECORD_FRAMES - recordedFrames;
    if (wantFrames > CHUNK_FRAMES) wantFrames = CHUNK_FRAMES;
    size_t got = 0;
    esp_err_t err = i2s_read(I2S_PORT, chunk, wantFrames * 2 * sizeof(int16_t),
                             &got, pdMS_TO_TICKS(200));
    if (err != ESP_OK || got == 0) {
      if (++emptyReads > 10) {
        Serial.println("[REC] I2S nao entregou audio; abortando");
        drawIdle("falha na gravacao");
        return false;
      }
      continue;
    }
    emptyReads = 0;
    size_t gotFrames = got / (2 * sizeof(int16_t));
    memcpy(recordBuffer + recordedFrames * 2, chunk,
           gotFrames * 2 * sizeof(int16_t));
    recordedFrames += gotFrames;

    uint32_t now = millis();
    if (now - lastDraw >= 200) {
      lastDraw = now;
      int peak = 0;
      for (size_t i = 0; i < gotFrames * 2; i++) {
        int a = chunk[i] < 0 ? -chunk[i] : chunk[i];
        if (a > peak) peak = a;
      }
      int remain = RECORD_SECONDS - (int)((now - started) / 1000);
      if (remain < 0) remain = 0;
      tft.fillRect(20, 130, 280, 60, ILI9341_BLACK);
      char line[24];
      snprintf(line, sizeof(line), "%d s", remain);
      drawCentered(130, line, ILI9341_WHITE, 3);
      int bar = peak * 280 / 16000;
      if (bar > 280) bar = 280;
      tft.drawRect(20, 172, 280, 14, ILI9341_WHITE);
      tft.fillRect(21, 173, bar, 12, ILI9341_RED);
    }
    if (now - started > (uint32_t)(RECORD_SECONDS + 3) * 1000) {
      Serial.println("[REC] Tempo esgotado gravando; abortando");
      drawIdle("tempo esgotado");
      return false;
    }
  }

  hasRecording = true;
  analyzeRecording();
  Serial.printf("[REC] %u quadros gravados em %lu ms (descartados %u bytes)\n",
                (unsigned)recordedFrames, (unsigned long)(millis() - started),
                (unsigned)discardBytes);
  return true;
}

bool playOnce() {
  if (!systemOk || !hasRecording) return false;

  tft.fillScreen(ILI9341_BLACK);
  drawCentered(40, "TOCANDO", ILI9341_GREEN, 4);
  drawCentered(100, "toque na tela para parar", ILI9341_WHITE, 2);

  i2s_zero_dma_buffer(I2S_PORT);
  digitalWrite(AMP_ENABLE_PIN, LOW);
  delay(50);

  bool cancelled = false;
  uint32_t started = millis();
  size_t frame = SKIP_FRAMES;
  int chunks = 0;
  while (frame < recordedFrames && !cancelled) {
    size_t n = recordedFrames - frame;
    if (n > CHUNK_FRAMES) n = CHUNK_FRAMES;
    for (size_t i = 0; i < n; i++) {
      // Fade de 10 ms nas pontas para nao estalar no alto-falante.
      size_t idx = frame + i;
      float fade = 1.0f;
      if (idx - SKIP_FRAMES < 441) fade = (float)(idx - SKIP_FRAMES) / 441.0f;
      size_t remaining = recordedFrames > idx ? recordedFrames - idx : 0;
      if (remaining < 441) fade = (float)remaining / 441.0f;
      float sample = (float)recordBuffer[idx * 2 + chosenChannel]
                     * playbackGain * fade;
      if (sample > 32767.0f) sample = 32767.0f;
      if (sample < -32768.0f) sample = -32768.0f;
      chunk[i * 2] = (int16_t)sample;
      chunk[i * 2 + 1] = (int16_t)sample;
    }
    size_t written = 0;
    size_t wantBytes = n * 2 * sizeof(int16_t);
    esp_err_t werr = i2s_write(I2S_PORT, chunk, wantBytes, &written,
                               pdMS_TO_TICKS(200));
    if (werr != ESP_OK || written != wantBytes) {
      Serial.printf("[PLAY] i2s_write falhou err=%d escrito=%u de %u\n",
                    (int)werr, (unsigned)written, (unsigned)wantBytes);
      digitalWrite(AMP_ENABLE_PIN, HIGH);
      return false;
    }
    frame += n;
    if ((++chunks % 8) == 0 && millis() - started > 700) {
      int x, y;
      if (readTouch(x, y)) cancelled = true;
    }
  }

  // 100 ms de silencio antes de desligar o amplificador (evita estalo).
  memset(chunk, 0, sizeof(chunk));
  size_t written = 0;
  for (int i = 0; i < 9; i++) {
    i2s_write(I2S_PORT, chunk, sizeof(chunk), &written, pdMS_TO_TICKS(200));
  }
  digitalWrite(AMP_ENABLE_PIN, HIGH);
  waitTouchRelease();
  Serial.printf("[PLAY] %s em %lu ms\n", cancelled ? "cancelado" : "concluido",
                (unsigned long)(millis() - started));
  return !cancelled;
}

void printStatus() {
  Serial.printf("[STATUS] v%s sistema=%s touch=%s gravacao=%s "
                "heap livre=%u PSRAM livre=%u\n",
                FW_VERSION, systemOk ? "ok" : "erro",
                touchReady ? "ok" : "nao", hasRecording ? "sim" : "nao",
                (unsigned)ESP.getFreeHeap(), (unsigned)ESP.getFreePsram());
}

// ---------------- Setup e loop ----------------
void setup() {
  Serial.begin(115200);
  delay(300);
  Serial.printf("\n[AMORA VOZ] v%s - etapa 1: gravar e tocar de volta\n",
                FW_VERSION);
  Serial.printf("[MEM] heap=%u livre=%u | PSRAM=%u livre=%u\n",
                (unsigned)ESP.getHeapSize(), (unsigned)ESP.getFreeHeap(),
                (unsigned)ESP.getPsramSize(), (unsigned)ESP.getFreePsram());

  pinMode(BOOT_BUTTON_PIN, INPUT_PULLUP);
  pinMode(AMP_ENABLE_PIN, OUTPUT);
  digitalWrite(AMP_ENABLE_PIN, HIGH);
  Wire.begin(I2C_SDA, I2C_SCL, 100000);
  Wire.setTimeOut(50);

  initDisplay();

  if (ESP.getPsramSize() == 0) {
    drawError("PSRAM nao detectada", "ative Ferramentas > PSRAM > OPI PSRAM");
    Serial.println("[ERRO] PSRAM nao detectada; ative OPI PSRAM no IDE");
    return;
  }
  recordBuffer = (int16_t *)ps_malloc(RECORD_FRAMES * 2 * sizeof(int16_t));
  if (recordBuffer == NULL) {
    drawError("sem memoria p/ gravar", "buffer de 5 s nao coube na PSRAM");
    Serial.println("[ERRO] ps_malloc falhou para o buffer de gravacao");
    return;
  }
  if (!i2sInit()) {
    drawError("falha no I2S", "veja o Monitor Serial");
    return;
  }
  if (!codecInit()) {
    drawError("codec nao respondeu", "ES8311 no I2C 0x18; veja o Serial");
    return;
  }

  systemOk = true;
  drawIdle(touchReady ? "" : "touch nao respondeu: use BOOT");
  printStatus();
  if (touchReady) {
    Serial.println("[OK] Toque em GRAVAR, fale 5 s e ouca de volta. "
                   "Serial: g=gravar p=tocar s=status");
  } else {
    Serial.println("[AVISO] Touch nao detectado; grave pelo botao BOOT "
                   "ou pelo Serial (g). Serial: g=gravar p=tocar s=status");
  }
}

void loop() {
  static bool touchWasDown = false;
  static bool bootWasDown = false;
  static uint32_t lastActionMs = 0;

  if (!systemOk) {
    // Tela de erro fica; so o comando de status responde.
    if (Serial.available() > 0) {
      char c = (char)Serial.read();
      if (c == 's' || c == 'S') printStatus();
    }
    delay(50);
    return;
  }

  bool acted = false;
  if (Serial.available() > 0) {
    char c = (char)Serial.read();
    if (c == 'g' || c == 'G') {
      if (recordOnce()) { delay(400); playOnce(); }
      acted = true;
    } else if (c == 'p' || c == 'P') {
      playOnce();
      acted = true;
    } else if (c == 's' || c == 'S') {
      printStatus();
    }
  }

  int x = -1, y = -1;
  bool down = readTouch(x, y);
  if (!acted && down && !touchWasDown && millis() - lastActionMs > 300) {
    bool inRecord = hasRecording
        ? (x >= 12 && x <= 152 && y >= 140 && y <= 212)
        : (x >= 40 && x <= 280 && y >= 130 && y <= 214);
    bool inPlay = hasRecording && x >= 168 && x <= 308 && y >= 140 && y <= 212;
    if (inRecord || inPlay) {
      Serial.printf("[TOUCH] x=%d y=%d\n", x, y);
      if (inPlay) {
        playOnce();
      } else if (recordOnce()) {
        delay(400);
        playOnce();
      }
      acted = true;
    }
  }
  touchWasDown = down;

  bool bootDown = digitalRead(BOOT_BUTTON_PIN) == LOW;
  if (!acted && bootDown && !bootWasDown && millis() - lastActionMs > 300) {
    Serial.println("[BOOT] gravar");
    if (recordOnce()) { delay(400); playOnce(); }
    acted = true;
  }
  bootWasDown = bootDown;

  if (acted) {
    drawIdle(hasRecording ? "ouviu sua voz?" : "");
    // Descarta comandos enfileirados e reamostra botoes: nada dispara sozinho.
    while (Serial.available() > 0) Serial.read();
    int tx, ty;
    touchWasDown = readTouch(tx, ty);
    bootWasDown = digitalRead(BOOT_BUTTON_PIN) == LOW;
    lastActionMs = millis();
  }

  delay(10);
}
