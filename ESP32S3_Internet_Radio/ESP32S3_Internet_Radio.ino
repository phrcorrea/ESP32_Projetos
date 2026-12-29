/*
===============================================================================
 INTERNET RADIO — ESP32-S3 / ES3C28P
 DOCUMENTACAO INCORPORADA AO FIRMWARE | REVISAO 1.5.4 | 28/12/2026
 BASE FUNCIONAL: InternetRadio_ES3C28P_Display_Sem_Piscadas.ino
===============================================================================
 STATUS CONFIRMADO EM TESTE PELO USUARIO
  [OK] Display ILI9341V em 320x240, orientacao horizontal.
  [OK] Atualizacao diferencial: tela estavel, sem piscadas ao tocar.
  [OK] Touch FT6336G: leitura I2C e botoes funcionando.
  [OK] Audio onboard ES8311: reproducao com velocidade e timbre normais.

 ESCOPO: Interface grafica 2.0: novo player, barra de volume touch,
         lista compacta e rolagem de metadata. Audio/I2S intactos.

 HARDWARE / PINAGEM UTILIZADA PELO CODIGO
  LCD ILI9341V: CS=10, DC=46, SCK=12, MOSI=11, MISO=13, BL=45.
  TOUCH FT6336G: I2C addr 0x38, SDA=16, SCL=15, RST=18, INT=17.
  CODEC ES8311: I2C addr 0x18 (SDA=16, SCL=15);
                I2S MCLK=4, BCLK=5, WS/LRCK=7, DOUT=8.
  AMPLIFICADOR: GPIO1 (habilitacao ativa em nivel baixo).
  RGB WS2812: GPIO42.
  NOTA: I2C e compartilhado entre codec e touch.

 DEPENDENCIAS
  Adafruit GFX Library; Adafruit ILI9341;
  PubSubClient (Nick O'Leary), para o controle remoto via MQTT;
  biblioteca Helix que fornece MP3DecoderHelix.h;
  framework ESP32 Arduino (WiFi, HTTPClient, WebServer, Wire, SPI,
  Preferences, driver/i2s, FreeRTOS).

 FUNCIONALIDADES
  33 radios HTTPS MP3; metadata ICY; 64 favoritos na NVS;
  controle web HTTP porta 80; LCD touchscreen (player e lista);
  volume, Play/Pause, Mute, navegacao, modos RGB reativos ao audio;
  reconexao automatica e buffer de audio.
  Controle remoto via MQTT (broker na nuvem, TLS porta 8883):
  a placa conecta para fora, assina <prefixo>/cmd, publica o estado
  retido em <prefixo>/state e disponibilidade em
  <prefixo>/availability (Last Will). Sem abrir porta no roteador.
  IP exibido sob o status Wi-Fi: http://<IP_DA_PLACA>/

 CONFIGURACAO E OPERACAO
  1. Copiar secrets.example.h para secrets.h e preencher o Wi-Fi e,
    para o controle remoto, os dados MQTT (host/usuario/senha).
  2. Selecionar ESP32S3 Dev Module / configuracoes de memoria da placa.
  3. Instalar as bibliotecas e compilar no Arduino IDE.
  4. Monitor Serial: 115200 baud. Consultar endereco IP na tela ou Serial.
  5. Acessar http://<IP_DA_PLACA>/ na mesma rede Wi-Fi.

 REGRAS DE MANUTENCAO — PRESERVAR NA PROXIMA VERSAO
  - TOUCH: rotacao do LCD = 1; coordenadas x=rawY, y=239-rawX.
    Ler FT6336 por polling; acionar uma vez por toque (debounce).
  - DISPLAY: em pagina inalterada, atualizar SOMENTE campos alterados.
    Nao executar fillScreen() em cada toque ou refresh periodico.
    Limpeza integral so e permitida em troca de pagina.
  - AUDIO: preservar inicializacao ES8311 e a configuracao atual de
    frequencia/canais e clocks I2S, validada pelo usuario.
  - Antes de mudar rotinas estaveis, salvar copia desta versao.

 HISTORICO RESUMIDO
  1.0 Adaptacao do radio ESP32-S3 para periféricos onboard ES3C28P.
  1.1 Adicao de LCD, touch e IP no display; ajuste de coordenadas.
  1.2 Correcoes de audio I2S e renderizacao parcial; validacao de campo
      de touch, audio e tela sem flicker; documentacao incorporada.

  1.3 Interface grafica 2.0, controle de volume em barra por toque e
      rolagem de textos longos; preservar base estavel em backup.
  1.4 Pacote seguro: timeout do Wi-Fi inicial, segredos em secrets.h,
      pagina web com textContent, validacao de argumentos e favoritos
      com limite unico e migracao sem ressurreicao. Audio intacto.
 1.5 Controle remoto via MQTT (HiveMQ Cloud, TLS com validacao de
      certificado): mqttTask no nucleo 0, comandos validados e
      enfileirados numa Queue do FreeRTOS, aplicados no loop() pelos
      mesmos caminhos do touch/web. Audio intacto.

 NOTAS DE SEGURANCA / LIMITACOES
  - Credenciais Wi-Fi e MQTT ficam em secrets.h; nao publicar.
  - O cliente HTTPS do stream usa setInsecure(): TLS sem validacao
    do certificado. O MQTT, ao contrario, valida o certificado do
    broker com a CA raiz ISRG Root X1 embutida (sem setInsecure).
  - Comandos MQTT devem ser publicados SEM retained, senao o broker
    reentrega o comando a cada reconexao da placa.
  - A validacao acima refere-se aos subsistemas reportados pelo usuario;
    nao constitui ensaio integral de todas as emissoras/condicoes de rede.
===============================================================================
*/

// ES3C28P LCD + Touch: Adafruit GFX / Adafruit ILI9341; FT6336 I2C.
/*
  ============================================================
  ESP32-S3 + ES3C28P
  INTERNET RADIO - ADAPTACAO PARA AUDIO ONBOARD
  33 RADIOS + FAVORITOS 64 BITS
  ============================================================

  - MP3 HTTPS
  - Helix Decoder
  - Codec onboard ES8311 + amplificador FM8002E
  - Stereo -> Mono L+R
  - Volume linear 0...100 %
  - Mute
  - Play / Pause
  - Favoritos
  - Favoritos preparados para ate 64 radios
  - Migracao automatica dos favoritos antigos 32 bits
  - NVS
  - Metadata ICY
  - RGB reativo ao audio
  - Modos RGB:
      0 = Desligado
      1 = Ritmo
      2 = Graves
      3 = Rainbow
  - Controle intensidade RGB
  - Buffer %
  - Reconexao automatica
  - Decoder Core 1
  - Rede Core 0
  - RGB Task separada
  - Lista com aproximadamente 4 radios visiveis
  - Rolagem corrigida
*/

#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <WebServer.h>
#include <PubSubClient.h>  // MQTT (Nick O'Leary)
#include <time.h>          // NTP: TLS valida data do certificado
#include <Preferences.h>
#include <Wire.h>
#include <SPI.h>
#include <Adafruit_GFX.h>
#include <Adafruit_ILI9341.h>

#include <driver/i2s.h>

#include <freertos/FreeRTOS.h>
#include <freertos/task.h>
#include <freertos/stream_buffer.h>
#include <freertos/queue.h>

#include "MP3DecoderHelix.h"

using namespace libhelix;

// Declaracoes antecipadas: o Arduino IDE gera prototipos das funcoes
// no topo do sketch, antes das definicoes destas structs (secao MQTT).
// Sem isto, compilar falha com "'MqttCommand' has not been declared".
struct MqttCommand;
struct MqttStateSnapshot;


// ============================================================
// WIFI
// ============================================================

// Credenciais fora do sketch: copie secrets.example.h para secrets.h
// na mesma pasta e preencha WIFI_SSID/WIFI_PASSWORD. Nao compartilhe
// o secrets.h. Sem ele, o firmware compila com valores de exemplo e
// apenas nao conecta no Wi-Fi.
#if __has_include("secrets.h")
#include "secrets.h"
#else
#define WIFI_SSID "CONFIGURE_SEU_WIFI"
#define WIFI_PASSWORD "CONFIGURE_SUA_SENHA"
#endif

// MQTT: mesmos campos no secrets.h. Sem host valido, o controle
// remoto fica desativado e o radio funciona como na revisao 1.4.
#ifndef MQTT_HOST
#define MQTT_HOST "CONFIGURE_SEU_BROKER"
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
#define MQTT_TOPIC_PREFIX "esp32-radio"
#endif


// ============================================================
// RADIOS
// ============================================================

struct RadioStation
{
  const char* name;
  const char* genre;
  const char* url;
};


RadioStation stations[] =
{
  // =========================================================
  // CLASSIC FM
  // =========================================================

  { "Classic FM", "Classical",
    "https://media-ice.musicradio.com/ClassicFMMP3" },

  { "Classic FM Calm", "Classical / Relax",
    "https://media-ice.musicradio.com/ClassicFMCalmMP3" },

  { "Classic FM Movies", "Movie Soundtracks",
    "https://media-ice.musicradio.com/ClassicFMMoviesMP3" },


  // =========================================================
  // GOLD
  // =========================================================

  { "Gold UK", "Oldies",
    "https://media-ice.musicradio.com/GoldMP3" },


  // =========================================================
  // HEART
  // =========================================================

  { "Heart UK", "Pop",
    "https://media-ice.musicradio.com/HeartUKMP3" },

  { "Heart 70s", "70s",
    "https://media-ice.musicradio.com/Heart70sMP3" },

  { "Heart 80s", "80s",
    "https://media-ice.musicradio.com/Heart80sMP3" },

  { "Heart 90s", "90s",
    "https://media-ice.musicradio.com/Heart90sMP3" },

  { "Heart 00s", "2000s",
    "https://media-ice.musicradio.com/Heart00sMP3" },

  { "Heart 10s", "2010s",
    "https://media-ice.musicradio.com/Heart10sMP3" },

  { "Heart Musicals", "Musicals",
    "https://media-the.musicradio.com/HeartMusicalsMP3" },


  // =========================================================
  // CAPITAL
  // =========================================================

  { "Capital London", "Hits",
    "https://media-ice.musicradio.com/CapitalMP3" },

  { "Capital UK", "Hits",
    "https://media-ice.musicradio.com/CapitalUKMP3" },

  { "Capital Dance", "Dance",
    "https://media-ice.musicradio.com/CapitalDanceMP3" },

  { "Capital Anthems", "Hits",
    "https://media-ice.musicradio.com/CapitalAnthemsMP3" },

  { "Capital XTRA", "Hip Hop / R&B",
    "https://media-ssl.musicradio.com/CapitalXTRALondonMP3" },

  { "Capital Chill", "Chill / Electronic",
    "https://media-ice.musicradio.com/CapitalChillMP3" },


  // =========================================================
  // RADIO X
  // =========================================================

  { "Radio X UK", "Alternative",
    "https://media-ice.musicradio.com/RadioXUKMP3" },

  { "Radio X London", "Alternative",
    "https://media-ice.musicradio.com/RadioXLondonMP3" },

  { "Radio X 90s", "Alternative 90s",
    "https://media-ice.musicradio.com/RadioX90sMP3" },

  { "Radio X 00s", "Alternative 2000s",
    "https://media-ice.musicradio.com/RadioX00sMP3" },

  { "Radio X Classic Rock", "Classic Rock",
    "https://media-ice.musicradio.com/RadioXClassicRockMP3" },

  { "Radio X Chilled", "Alternative Chill",
    "https://media-ice.musicradio.com/RadioXChilledMP3" },


  // =========================================================
  // SMOOTH
  // =========================================================

  { "Smooth UK", "Easy Listening",
    "https://media-ice.musicradio.com/SmoothUKMP3" },

  { "Smooth 70s", "70s",
    "https://media-ice.musicradio.com/Smooth70sMP3" },

  { "Smooth 80s", "80s",
    "https://media-ice.musicradio.com/Smooth80sMP3" },

  { "Smooth Chill", "Chill",
    "https://media-ice.musicradio.com/SmoothChillMP3" },

  { "Smooth Country", "Country",
    "https://media-ice.musicradio.com/SmoothCountryMP3" },

  { "Smooth Relax", "Relax",
    "https://media-the.musicradio.com/SmoothRelaxMP3" },

  { "Smooth Soul", "Soul / R&B",
    "https://media-the.musicradio.com/SmoothSoulMP3" },


  // =========================================================
  // LBC
  // =========================================================

  { "LBC UK", "News / Talk",
    "https://media-the.musicradio.com/LBCUKMP3" },

  { "LBC News", "News",
    "https://media-the.musicradio.com/LBCNewsUKMP3" },


  // =========================================================
  // BIG TOP 40
  // =========================================================

  { "Big Top 40", "Hits",
    "https://media-ice.musicradio.com/BigTop40MP3" }
};


const int stationCount =
  sizeof(stations) /
  sizeof(stations[0]);


// ============================================================
// RADIO
// ============================================================

volatile int requestedStation = 0;
volatile int activeStation = -1;

volatile bool stationChangeRequested = false;

volatile bool radioConnected = false;

volatile bool playbackEnabled = true;

volatile bool muted = false;

int lastGoodStation = 0;

uint8_t consecutiveFailures = 0;


// ============================================================
// FAVORITOS - 64 BITS
// ============================================================

uint64_t favoriteMask = 0;

volatile bool favoritesOnly = false;


bool isFavorite(int id)
{
  if(id < 0 || id >= 64)
  {
    return false;
  }

  return
    (favoriteMask & (1ULL << id)) != 0;
}


int favoriteCount()
{
  int count = 0;

  for(int i = 0; i < stationCount; i++)
  {
    if(isFavorite(i))
    {
      count++;
    }
  }

  return count;
}


const int MAX_FAVORITES = 5;

void markSettingsDirty();


// Unico caminho para mudar favoritos: touch e web passam por aqui,
// entao o limite vale igual nos dois.
bool setFavorite(int id, bool enabled)
{
  if(id < 0 || id >= stationCount || id >= 64)
  {
    return false;
  }

  if(isFavorite(id) == enabled)
  {
    return true;
  }

  if(enabled && favoriteCount() >= MAX_FAVORITES)
  {
    return false;
  }

  if(enabled)
  {
    favoriteMask |= (1ULL << id);
  }
  else
  {
    favoriteMask &= ~(1ULL << id);
  }

  markSettingsDirty();
  return true;
}


bool toggleFavoriteStation(int id)
{
  if(id < 0 || id >= stationCount || id >= 64)
  {
    return false;
  }

  return setFavorite(id, !isFavorite(id));
}


// ============================================================
// I2S
// ============================================================

#define I2S_PORT I2S_NUM_0

#define I2S_MCLK 4
#define I2S_BCLK 5
#define I2S_LRC  7
#define I2S_DOUT 8  // Saida ESP32 -> entrada ES8311
#define ES8311_ADDR 0x18
#define ES8311_SDA 16
#define ES8311_SCL 15
#define AMP_ENABLE_PIN 1  // LOW habilita FM8002E


// ============================================================
// AUDIO
// ============================================================

volatile uint8_t volumePercent = 20;

volatile int currentSampleRate = 0; // Forca configurar I2S no primeiro quadro
volatile int currentChannels = 2;
volatile int currentBitrate = 0;

volatile bool decoderActive = false;

volatile uint32_t totalBytesReceived = 0;
volatile uint32_t totalBytesDecoded = 0;


// ============================================================
// NIVEL AUDIO
// ============================================================

volatile uint8_t audioLevel = 0;

volatile uint8_t bassLevel = 0;

volatile bool beatDetected = false;

volatile uint32_t lastAudioFrameMs = 0;


// ============================================================
// RGB
// ============================================================

#define RADIO_RGB_PIN 42  // WS2812 integrado ES3C28P

enum RgbMode : uint8_t {
  RGB_OFF = 0,
  RGB_RHYTHM = 1,
  RGB_BASS = 2,
  RGB_RAINBOW = 3
};

volatile uint8_t rgbMode = RGB_RHYTHM;
volatile uint8_t rgbIntensityPercent = 40;
uint8_t rgbHue = 0;
uint16_t rgbSmoothLevel = 0;

// ============================================================
// BUFFER
// ============================================================

#define AUDIO_BUFFER_SIZE (32 * 1024)
#define AUDIO_TRIGGER_SIZE 1024

StreamBufferHandle_t audioStreamBuffer;


// ============================================================
// FLUSH
// ============================================================

volatile bool decoderFlushRequested =
  false;

volatile bool decoderFlushComplete =
  true;


// ============================================================
// METADATA
// ============================================================

portMUX_TYPE metadataMux =
  portMUX_INITIALIZER_UNLOCKED;

char currentArtist[96] = "";

char currentTitle[160] = "";


// ============================================================
// DIAGNOSTICO
// ============================================================

volatile uint32_t lastNetworkDataMs = 0;

volatile uint32_t lastDecoderDataMs = 0;

volatile uint32_t reconnectCount = 0;

char lastError[80] =
  "Nenhum";


// ============================================================
// NVS
// ============================================================

Preferences preferences;

volatile bool settingsDirty = false;

uint32_t settingsDirtyTime = 0;


// ============================================================
// WEB
// ============================================================

WebServer server(80);


// ============================================================
// HTML
// ============================================================

const char MAIN_page[] PROGMEM =
R"=====(
<!DOCTYPE html>

<html>

<head>

<meta charset="UTF-8">

<meta
 name="viewport"
 content="width=device-width, initial-scale=1.0">

<title>ESP32 Internet Radio</title>


<style>

body
{
  font-family:Arial,sans-serif;
  background:#101820;
  color:white;
  text-align:center;
  margin:0;
  padding:10px;
  font-size:13px;
}

h1
{
  color:#40c4ff;
  font-size:22px;
  margin:8px 0 10px 0;
}

h2
{
  font-size:16px;
  margin:4px 0 10px 0;
}

.card
{
  background:#1c2833;
  border-radius:13px;
  padding:14px;
  margin:10px auto;
  max-width:540px;
  box-shadow:0 0 14px rgba(0,0,0,0.35);
}

.station
{
  color:#00e676;
  font-size:22px;
  font-weight:bold;
}

.genre
{
  color:#aaa;
  font-size:12px;
  margin-top:4px;
}

.track
{
  margin-top:10px;
  color:#fff;
  font-size:14px;
  font-weight:bold;
}

.artist
{
  color:#aaa;
  font-size:12px;
  margin-top:3px;
}

.statusOnline
{
  color:#00e676;
  font-weight:bold;
  margin-top:9px;
}

.statusOffline
{
  color:#ff5252;
  font-weight:bold;
  margin-top:9px;
}

.navRow
{
  display:flex;
  justify-content:center;
  align-items:center;
  gap:10px;
  margin-top:12px;
}

.navButton
{
  width:62px;
  height:46px;
  border:none;
  border-radius:11px;
  background:#40c4ff;
  font-size:24px;
  font-weight:bold;
}

.stationNumber
{
  min-width:75px;
  color:#ccc;
}

.actionRow
{
  display:flex;
  gap:8px;
  margin-top:10px;
}

.actionButton
{
  flex:1;
  border:none;
  border-radius:10px;
  padding:11px 5px;
  background:#30495c;
  color:white;
  font-weight:bold;
}

.actionButton.active
{
  background:#00a86b;
}


.radioList
{
  height:214px;
  overflow-y:auto;
  overscroll-behavior:contain;
  scroll-behavior:smooth;
  touch-action:pan-y;
}

.radioItem
{
  width:100%;
  box-sizing:border-box;
  border:none;
  border-radius:9px;
  background:#263746;
  color:white;
  padding:8px 10px;
  margin:5px 0;
  min-height:43px;
  text-align:left;
  cursor:pointer;

  display:flex;
  justify-content:space-between;
  align-items:center;
}

.radioItem.active
{
  background:#00a86b;
}

.radioText
{
  pointer-events:none;
}

.radioName
{
  font-size:14px;
  font-weight:bold;
}

.radioGenre
{
  color:#bbb;
  font-size:10px;
  margin-top:2px;
}

.favorite
{
  font-size:22px;
  padding:4px 8px;
  color:#777;
}

.favorite.on
{
  color:#ffd740;
}

.controlValue
{
  color:#00e676;
  font-size:26px;
  font-weight:bold;
  margin:4px 0 7px 0;
}

input[type=range]
{
  width:95%;
}

select
{
  width:95%;
  padding:8px;
  border-radius:8px;
}

.bufferBar
{
  width:100%;
  height:12px;
  background:#27323b;
  border-radius:8px;
  overflow:hidden;
}

.bufferFill
{
  height:100%;
  width:0%;
  background:#00e676;
}

table
{
  width:100%;
  text-align:left;
  font-size:12px;
}

td
{
  padding:4px;
}

.value
{
  text-align:right;
  color:#40c4ff;
  font-weight:bold;
}

</style>

</head>


<body>


<h1>ESP32 Internet Radio</h1>


<div class="card">

<div
 id="stationName"
 class="station">

Classic FM

</div>


<div
 id="genre"
 class="genre">

Classical

</div>


<div
 id="track"
 class="track">

---

</div>


<div
 id="artist"
 class="artist">

---

</div>


<div
 id="radioStatus"
 class="statusOffline">

Conectando...

</div>


<div class="navRow">

<button
 class="navButton"
 onclick="previousStation()">

&#9664;

</button>


<div
 id="stationNumber"
 class="stationNumber">

-- / --

</div>


<button
 class="navButton"
 onclick="nextStation()">

&#9654;

</button>

</div>


<div class="actionRow">

<button
 id="playButton"
 class="actionButton"
 onclick="togglePlay()">

PAUSE

</button>


<button
 id="muteButton"
 class="actionButton"
 onclick="toggleMute()">

MUTE

</button>

</div>


<div class="actionRow">

<button
 id="favoritesModeButton"
 class="actionButton"
 onclick="toggleFavoritesMode()">

TODAS

</button>

</div>

</div>


<div class="card">

<h2>Radios</h2>

<div
 id="radioList"
 class="radioList">

Carregando...

</div>

</div>


<div class="card">

<h2>Volume</h2>

<div
 id="volumeValue"
 class="controlValue">

20%

</div>

<input
 type="range"
 min="0"
 max="100"
 value="20"
 id="volumeSlider"
 oninput="changeVolume(this.value)">

</div>


<div class="card">

<h2>Iluminacao RGB</h2>

<select
 id="rgbMode"
 onchange="changeRgbMode(this.value)">

<option value="0">Desligado</option>
<option value="1">Ritmo</option>
<option value="2">Graves</option>
<option value="3">Rainbow</option>

</select>


<div
 id="rgbIntensityValue"
 class="controlValue">

40%

</div>


<input
 type="range"
 min="0"
 max="100"
 value="40"
 id="rgbIntensitySlider"
 oninput="changeRgbIntensity(this.value)">

</div>


<div class="card">

<h2>Buffer</h2>

<div class="bufferBar">

<div
 id="bufferFill"
 class="bufferFill">

</div>

</div>


<div
 id="bufferText"
 style="margin-top:6px">

0%

</div>

</div>


<div class="card">

<h2>Status</h2>

<table>

<tr>
<td>WiFi</td>
<td id="wifi" class="value">---</td>
</tr>

<tr>
<td>RSSI</td>
<td id="rssi" class="value">---</td>
</tr>

<tr>
<td>Sample Rate</td>
<td id="sampleRate" class="value">---</td>
</tr>

<tr>
<td>Canais MP3</td>
<td id="channels" class="value">---</td>
</tr>

<tr>
<td>Saida</td>
<td class="value">MONO L+R</td>
</tr>

<tr>
<td>Bitrate</td>
<td id="bitrate" class="value">---</td>
</tr>

<tr>
<td>Nivel</td>
<td id="audioLevel" class="value">---</td>
</tr>

<tr>
<td>Graves</td>
<td id="bassLevel" class="value">---</td>
</tr>

<tr>
<td>Reconexoes</td>
<td id="reconnects" class="value">---</td>
</tr>

<tr>
<td>Heap</td>
<td id="heap" class="value">---</td>
</tr>

<tr>
<td>Ultimo erro</td>
<td id="lastError" class="value">---</td>
</tr>

</table>

</div>


<script>

let stationData = [];

let currentRequestedStation = 0;

let totalStations = 1;

let favoritesOnly = false;

let changingVolume = false;

let changingRgbIntensity = false;

let currentPlayback = true;

let currentMuted = false;


function loadStations()
{
  fetch("/stations")

  .then(r => r.json())

  .then(data =>
  {
    stationData = data;

    totalStations =
      data.length;

    drawStationList();
  });
}


function drawStationList()
{
  const list =
    document.getElementById(
      "radioList"
    );


  list.textContent = "";


  stationData.forEach(station =>
  {
    if(
      favoritesOnly &&
      !station.favorite
    )
    {
      return;
    }


    const row =
      document.createElement(
        "div"
      );


    row.className =
      "radioItem";


    row.id =
      "radio_" +
      station.id;


    row.onclick =
      function()
      {
        tuneStation(
          station.id
        );
      };


    const text =
      document.createElement(
        "div"
      );


    text.className =
      "radioText";


    const nameDiv =
      document.createElement(
        "div"
      );

    nameDiv.className =
      "radioName";

    nameDiv.textContent =
      station.name;

    const genreDiv =
      document.createElement(
        "div"
      );

    genreDiv.className =
      "radioGenre";

    genreDiv.textContent =
      station.genre;

    text.appendChild(
      nameDiv
    );

    text.appendChild(
      genreDiv
    );


    const fav =
      document.createElement(
        "div"
      );


    fav.className =
      station.favorite
      ?
      "favorite on"
      :
      "favorite";


    fav.textContent =
      "★";


    fav.onclick =
      function(e)
      {
        e.stopPropagation();

        toggleFavorite(
          station.id
        );
      };


    row.appendChild(
      text
    );


    row.appendChild(
      fav
    );


    list.appendChild(
      row
    );
  });


  updateActiveStation(
    false
  );
}


function updateActiveStation(
  scrollToRadio
)
{
  document
    .querySelectorAll(
      ".radioItem"
    )
    .forEach(item =>
    {
      item.classList.remove(
        "active"
      );
    });


  const item =
    document.getElementById(
      "radio_" +
      currentRequestedStation
    );


  if(!item)
  {
    return;
  }


  item.classList.add(
    "active"
  );


  if(!scrollToRadio)
  {
    return;
  }


  const list =
    document.getElementById(
      "radioList"
    );


  if(!list)
  {
    return;
  }


  const listRect =
    list.getBoundingClientRect();


  const itemRect =
    item.getBoundingClientRect();


  const itemTop =
    itemRect.top -
    listRect.top +
    list.scrollTop;


  const itemBottom =
    itemTop +
    item.offsetHeight;


  const visibleTop =
    list.scrollTop;


  const visibleBottom =
    visibleTop +
    list.clientHeight;


  if(itemTop < visibleTop)
  {
    list.scrollTo(
    {
      top:
        Math.max(
          0,
          itemTop - 5
        ),

      behavior:"smooth"
    });
  }


  else if(
    itemBottom >
    visibleBottom
  )
  {
    list.scrollTo(
    {
      top:
        itemBottom -
        list.clientHeight +
        5,

      behavior:"smooth"
    });
  }
}


function tuneStation(id)
{
  currentRequestedStation =
    id;


  updateActiveStation(
    true
  );


  fetch(
    "/station?id=" + id
  );
}


function previousStation()
{
  fetch(
    "/navigate?dir=-1"
  );
}


function nextStation()
{
  fetch(
    "/navigate?dir=1"
  );
}


function toggleFavorite(id)
{
  const station =
    stationData.find(
      item => item.id === id
    );

  const desired =
    station && station.favorite
    ? 0
    : 1;

  fetch(
    "/favorite?id=" +
    id +
    "&value=" +
    desired
  )

  .then(() =>
  {
    loadStations();
  });
}


function toggleFavoritesMode()
{
  favoritesOnly =
    !favoritesOnly;


  fetch(
    "/favoritesMode?value=" +
    (
      favoritesOnly
      ?
      1
      :
      0
    )
  );


  drawStationList();
}


function togglePlay()
{
  currentPlayback =
    !currentPlayback;

  fetch(
    "/playback?value=" +
    (
      currentPlayback
      ? 1
      : 0
    )
  );
}


function toggleMute()
{
  currentMuted =
    !currentMuted;

  fetch(
    "/mute?value=" +
    (
      currentMuted
      ? 1
      : 0
    )
  );
}


function changeVolume(v)
{
  changingVolume =
    true;


  document.getElementById(
    "volumeValue"
  ).textContent =
    v + "%";


  fetch(
    "/volume?value=" +
    v
  );


  setTimeout(
    () =>
      changingVolume =
        false,
    300
  );
}


function changeRgbIntensity(v)
{
  changingRgbIntensity =
    true;


  document.getElementById(
    "rgbIntensityValue"
  ).textContent =
    v + "%";


  fetch(
    "/rgbIntensity?value=" +
    v
  );


  setTimeout(
    () =>
      changingRgbIntensity =
        false,
    300
  );
}


function changeRgbMode(v)
{
  fetch(
    "/rgbMode?value=" +
    v
  );
}


function updateStatus()
{
  fetch("/status")

  .then(r => r.json())

  .then(data =>
  {
    const stationChanged =
      currentRequestedStation !=
      data.requestedStation;


    currentRequestedStation =
      data.requestedStation;


    const favoritesModeChanged =
      favoritesOnly !=
      data.favoritesOnly;


    favoritesOnly =
      data.favoritesOnly;

    currentPlayback =
      data.playback;

    currentMuted =
      data.muted;


    document.getElementById(
      "stationName"
    ).textContent =
      data.station;


    document.getElementById(
      "genre"
    ).textContent =
      data.genre;


    document.getElementById(
      "track"
    ).textContent =
      data.title || "---";


    document.getElementById(
      "artist"
    ).textContent =
      data.artist || "---";


    document.getElementById(
      "stationNumber"
    ).textContent =
      (data.requestedStation + 1)
      +
      " / "
      +
      data.stationCount;


    const status =
      document.getElementById(
        "radioStatus"
      );


    if(data.radio)
    {
      status.textContent =
        "RADIO CONECTADO";

      status.className =
        "statusOnline";
    }

    else
    {
      status.textContent =
        data.playback
        ?
        "CONECTANDO..."
        :
        "PAUSADO";

      status.className =
        "statusOffline";
    }


    document.getElementById(
      "playButton"
    ).textContent =
      data.playback
      ?
      "PAUSE"
      :
      "PLAY";


    document.getElementById(
      "muteButton"
    ).textContent =
      data.muted
      ?
      "SOM ON"
      :
      "MUTE";


    document.getElementById(
      "favoritesModeButton"
    ).textContent =
      data.favoritesOnly
      ?
      "FAVORITOS"
      :
      "TODAS";


    document.getElementById(
      "wifi"
    ).textContent =
      data.wifi;


    document.getElementById(
      "rssi"
    ).textContent =
      data.rssi +
      " dBm";


    document.getElementById(
      "sampleRate"
    ).textContent =
      data.sampleRate +
      " Hz";


    document.getElementById(
      "channels"
    ).textContent =
      data.channels;


    document.getElementById(
      "bitrate"
    ).textContent =
      data.bitrate;


    document.getElementById(
      "audioLevel"
    ).textContent =
      data.audioLevel +
      "%";


    document.getElementById(
      "bassLevel"
    ).textContent =
      data.bassLevel +
      "%";


    document.getElementById(
      "reconnects"
    ).textContent =
      data.reconnects;


    document.getElementById(
      "heap"
    ).textContent =
      data.heap;


    document.getElementById(
      "lastError"
    ).textContent =
      data.lastError;


    document.getElementById(
      "bufferText"
    ).textContent =
      data.bufferPercent +
      "%";


    document.getElementById(
      "bufferFill"
    ).style.width =
      data.bufferPercent +
      "%";


    if(!changingVolume)
    {
      document.getElementById(
        "volumeSlider"
      ).value =
        data.volume;


      document.getElementById(
        "volumeValue"
      ).textContent =
        data.volume +
        "%";
    }


    if(!changingRgbIntensity)
    {
      document.getElementById(
        "rgbIntensitySlider"
      ).value =
        data.rgbIntensity;


      document.getElementById(
        "rgbIntensityValue"
      ).textContent =
        data.rgbIntensity +
        "%";
    }


    document.getElementById(
      "rgbMode"
    ).value =
      data.rgbMode;


    if(favoritesModeChanged)
    {
      drawStationList();
    }


    updateActiveStation(
      stationChanged
    );
  });
}


loadStations();

updateStatus();


setInterval(
  updateStatus,
  1000
);

</script>

</body>

</html>
)=====";


// ============================================================
// SETTINGS
// ============================================================

void markSettingsDirty()
{
  settingsDirty =
    true;


  settingsDirtyTime =
    millis();
}


void saveSettingsIfNeeded()
{
  if(!settingsDirty)
  {
    return;
  }


  if(
    millis() -
    settingsDirtyTime <
    2000
  )
  {
    return;
  }


  preferences.putInt(
    "station",
    requestedStation
  );


  preferences.putUChar(
    "volume",
    volumePercent
  );


  preferences.putBool(
    "muted",
    muted
  );


  preferences.putUChar(
    "rgbMode",
    rgbMode
  );


  preferences.putUChar(
    "rgbInt",
    rgbIntensityPercent
  );


  // ==========================================================
  // FAVORITOS 64 BITS
  // ==========================================================

  preferences.putULong64(
    "favorites64",
    favoriteMask
  );


  preferences.putBool(
    "favOnly",
    favoritesOnly
  );


  settingsDirty =
    false;
}


// ============================================================
// JSON ESCAPE
// ============================================================

String jsonEscape(
  const char* text
)
{
  String out;


  while(*text)
  {
    char c =
      *text++;


    if(c == '"')
    {
      out += "\\\"";
    }

    else if(c == '\\')
    {
      out += "\\\\";
    }

    else if(
      c != '\r' &&
      c != '\n'
    )
    {
      out += c;
    }
  }


  return out;
}


// ============================================================
// METADATA
// ============================================================

void clearMetadata()
{
  portENTER_CRITICAL(
    &metadataMux
  );


  currentArtist[0] =
    0;


  currentTitle[0] =
    0;


  portEXIT_CRITICAL(
    &metadataMux
  );
}


void processMetadata(
  const char* metadata
)
{
  String text =
    metadata;


  int start =
    text.indexOf(
      "StreamTitle='"
    );


  if(start < 0)
  {
    return;
  }


  start += 13;


  int end =
    text.indexOf(
      "';",
      start
    );


  if(end < 0)
  {
    return;
  }


  String title =
    text.substring(
      start,
      end
    );


  title.trim();


  String artist = "";


  int separator =
    title.indexOf(
      " - "
    );


  if(separator > 0)
  {
    artist =
      title.substring(
        0,
        separator
      );


    title =
      title.substring(
        separator + 3
      );
  }


  artist.trim();

  title.trim();


  portENTER_CRITICAL(
    &metadataMux
  );


  strncpy(
    currentArtist,
    artist.c_str(),
    sizeof(currentArtist) - 1
  );


  currentArtist[
    sizeof(currentArtist) - 1
  ] = 0;


  strncpy(
    currentTitle,
    title.c_str(),
    sizeof(currentTitle) - 1
  );


  currentTitle[
    sizeof(currentTitle) - 1
  ] = 0;


  portEXIT_CRITICAL(
    &metadataMux
  );
}


// ============================================================
// HSV -> RGB
// ============================================================

void hsvToRgb(
  uint8_t h,
  uint8_t s,
  uint8_t v,
  uint8_t &r,
  uint8_t &g,
  uint8_t &b
)
{
  if(s == 0)
  {
    r = v;
    g = v;
    b = v;

    return;
  }


  uint8_t region =
    h / 43;


  uint8_t remainder =
    (h - region * 43) * 6;


  uint8_t p =
    (v * (255 - s)) >> 8;


  uint8_t q =
    (
      v *
      (
        255 -
        ((s * remainder) >> 8)
      )
    ) >> 8;


  uint8_t t =
    (
      v *
      (
        255 -
        (
          (s *
          (255 - remainder)) >> 8
        )
      )
    ) >> 8;


  switch(region)
  {
    case 0:
      r = v;
      g = t;
      b = p;
      break;

    case 1:
      r = q;
      g = v;
      b = p;
      break;

    case 2:
      r = p;
      g = v;
      b = t;
      break;

    case 3:
      r = p;
      g = q;
      b = v;
      break;

    case 4:
      r = t;
      g = p;
      b = v;
      break;

    default:
      r = v;
      g = p;
      b = q;
      break;
  }
}


// ============================================================
// RGB
// ============================================================

uint8_t getRgbMaxBrightness()
{
  return
    (
      (uint16_t)
      rgbIntensityPercent *
      255
    )
    /
    100;
}


void updateRgbShow()
{
  uint8_t maxBrightness =
    getRgbMaxBrightness();


  if(
    rgbMode == RGB_OFF
    ||
    maxBrightness == 0
  )
  {
    rgbLedWrite(
      RADIO_RGB_PIN,
      0,
      0,
      0
    );


    return;
  }


  uint8_t targetLevel = 0;


  if(rgbMode == RGB_RHYTHM)
  {
    targetLevel =
      audioLevel;


    if(beatDetected)
    {
      beatDetected =
        false;


      rgbHue +=
        39;


      if(targetLevel < 190)
      {
        targetLevel =
          190;
      }
    }
  }


  else if(rgbMode == RGB_BASS)
  {
    targetLevel =
      bassLevel;


    if(beatDetected)
    {
      beatDetected =
        false;


      rgbHue +=
        55;
    }
  }


  else if(rgbMode == RGB_RAINBOW)
  {
    rgbHue++;


    targetLevel =
      max(
        (int)audioLevel,
        80
      );
  }


  rgbSmoothLevel =
    (
      rgbSmoothLevel * 3
      +
      targetLevel
    )
    /
    4;


  if(
    !radioConnected
    ||
    millis() -
    lastAudioFrameMs >
    800
  )
  {
    rgbSmoothLevel =
      (
        rgbSmoothLevel *
        3
      )
      /
      4;
  }


  uint8_t brightness =
    (
      rgbSmoothLevel *
      maxBrightness
    )
    /
    255;


  uint8_t r;
  uint8_t g;
  uint8_t b;


  hsvToRgb(
    rgbHue,
    255,
    brightness,
    r,
    g,
    b
  );


  rgbLedWrite(
    RADIO_RGB_PIN,
    r,
    g,
    b
  );
}


void rgbTask(
  void* param
)
{
  while(true)
  {
    updateRgbShow();


    vTaskDelay(
      pdMS_TO_TICKS(20)
    );
  }
}


// ============================================================
// ES8311 - codec integrado da ES3C28P
// Inicia DAC para 16 bits I2S, clock de 44,1 kHz.
// Requer MCLK no GPIO4; ES8311 opera como escravo I2S.
// Clock 256Fs / BCLK 32Fs para PCM I2S de 16 bits x 2 slots.
// ============================================================

bool codecWrite(uint8_t reg, uint8_t value)
{
  Wire.beginTransmission(ES8311_ADDR);
  Wire.write(reg);
  Wire.write(value);
  return Wire.endTransmission() == 0;
}

bool codecInit()
{
  pinMode(AMP_ENABLE_PIN, OUTPUT);
  digitalWrite(AMP_ENABLE_PIN, HIGH); // Amplificador inicialmente desligado
  Wire.begin(ES8311_SDA, ES8311_SCL, 100000);
  Wire.beginTransmission(ES8311_ADDR);
  if (Wire.endTransmission() != 0) {
    Serial.println("[ES8311] Codec nao encontrado no I2C 0x18");
    return false;
  }

  // Sequencia basica de inicializacao do ES8311 (DAC).
  codecWrite(0x00, 0x1F);
  delay(20);
  codecWrite(0x00, 0x00);
  codecWrite(0x00, 0x80);
  codecWrite(0x01, 0x3F); // Fonte MCLK externa
  codecWrite(0x02, 0x00);
  codecWrite(0x03, 0x10);
  codecWrite(0x04, 0x10);
  codecWrite(0x05, 0x00);
  codecWrite(0x06, 0x07); // MCLK 256*Fs / BCLK 32*Fs = 8 (16-bit stereo)
  codecWrite(0x07, 0x00);
  codecWrite(0x08, 0xFF);
  codecWrite(0x09, 0x0C); // I2S, 16 bits
  codecWrite(0x0A, 0x0C);
  codecWrite(0x0D, 0x01);
  codecWrite(0x0E, 0x02);
  codecWrite(0x12, 0x00);
  codecWrite(0x13, 0x10);
  codecWrite(0x1C, 0x6A);
  codecWrite(0x37, 0x08);
  codecWrite(0x32, 0xC0); // Volume do codec fixo; volume web ajusta PCM
  digitalWrite(AMP_ENABLE_PIN, LOW);
  Serial.println("[ES8311] Codec inicializado e amplificador habilitado");
  return true;
}

// ============================================================
// I2S
// ============================================================

void i2sInit()
{
  i2s_config_t config = {};


  config.mode =
    (i2s_mode_t)
    (
      I2S_MODE_MASTER |
      I2S_MODE_TX
    );


  config.sample_rate =
    44100;


  config.bits_per_sample =
    I2S_BITS_PER_SAMPLE_16BIT;


  config.channel_format =
    I2S_CHANNEL_FMT_RIGHT_LEFT;


  config.communication_format =
    I2S_COMM_FORMAT_STAND_I2S;


  config.intr_alloc_flags =
    ESP_INTR_FLAG_LEVEL1;


  config.dma_buf_count =
    12;


  config.dma_buf_len =
    512;


  config.use_apll =
    false;


  config.tx_desc_auto_clear =
    true;


  config.fixed_mclk =
    0;


  i2s_pin_config_t pins = {};


  pins.mck_io_num = I2S_MCLK;

  pins.bck_io_num =
    I2S_BCLK;


  pins.ws_io_num =
    I2S_LRC;


  pins.data_out_num =
    I2S_DOUT;


  pins.data_in_num =
    I2S_PIN_NO_CHANGE;


  esp_err_t err =
    i2s_driver_install(
      I2S_PORT,
      &config,
      0,
      NULL
    );


  if(err != ESP_OK)
  {
    Serial.printf(
      "ERRO I2S: %d\n",
      err
    );


    return;
  }


  i2s_set_pin(
    I2S_PORT,
    &pins
  );


  i2s_zero_dma_buffer(
    I2S_PORT
  );
}


// ============================================================
// AUDIO CALLBACK
// ============================================================

void audioCallback(
  MP3FrameInfo &info,
  int16_t *pcm,
  size_t len
)
{
  decoderActive =
    true;


  lastAudioFrameMs =
    millis();


  lastDecoderDataMs =
    millis();


  currentBitrate =
    info.bitrate;


  if(
    info.samprate !=
    currentSampleRate
    ||
    info.nChans !=
    currentChannels
  )
  {
    currentSampleRate =
      info.samprate;


    currentChannels =
      info.nChans;


    Serial.printf(
      "Audio: %d Hz | %d canais | %d bps\n",
      info.samprate,
      info.nChans,
      info.bitrate
    );


    i2s_set_clk(
      I2S_PORT,
      info.samprate,
      I2S_BITS_PER_SAMPLE_16BIT,
      I2S_CHANNEL_STEREO // slots fixos, mesmo com MP3 mono
    );
  }


  // ==========================================================
  // STEREO -> MONO
  // ==========================================================

  if(info.nChans == 2)
  {
    for(
      size_t i = 0;
      i + 1 < len;
      i += 2
    )
    {
      int32_t left =
        pcm[i];


      int32_t right =
        pcm[i + 1];


      int32_t mono =
        (
          left +
          right
        )
        /
        2;


      pcm[i] =
        (int16_t)mono;


      pcm[i + 1] =
        (int16_t)mono;
    }
  }


  uint32_t sum = 0;
  uint32_t peak = 0;
  uint32_t bassSum = 0;
  uint32_t count = 0;


  static int32_t bassFilter = 0;


  size_t step =
    (
      info.nChans == 2
    )
    ?
    2
    :
    1;


  for(
    size_t i = 0;
    i < len;
    i += step * 8
  )
  {
    int32_t raw =
      pcm[i];


    int32_t absolute =
      raw;


    if(absolute < 0)
    {
      absolute =
        -absolute;
    }


    sum +=
      absolute;


    if(
      (uint32_t)absolute >
      peak
    )
    {
      peak =
        absolute;
    }


    bassFilter +=
      (
        raw -
        bassFilter
      )
      /
      16;


    int32_t bassAbsolute =
      bassFilter;


    if(bassAbsolute < 0)
    {
      bassAbsolute =
        -bassAbsolute;
    }


    bassSum +=
      bassAbsolute;


    count++;
  }


  if(count > 0)
  {
    uint32_t average =
      sum /
      count;


    uint32_t bassAverage =
      bassSum /
      count;


    uint32_t avgLevel =
      (
        average *
        255
      )
      /
      7000;


    if(avgLevel > 255)
    {
      avgLevel = 255;
    }


    uint32_t peakLevel =
      (
        peak *
        255
      )
      /
      32767;


    if(peakLevel > 255)
    {
      peakLevel = 255;
    }


    audioLevel =
      (
        avgLevel * 3
        +
        peakLevel
      )
      /
      4;


    uint32_t bass =
      (
        bassAverage *
        255
      )
      /
      3200;


    if(bass > 255)
    {
      bass = 255;
    }


    bassLevel =
      bass;


    static uint32_t envelope =
      1000;


    static uint32_t lastBeat =
      0;


    envelope =
      (
        envelope * 15
        +
        bassAverage
      )
      /
      16;


    uint32_t threshold =
      envelope +
      envelope / 2;


    if(
      bassAverage >
      threshold
      &&
      bassAverage >
      400
      &&
      millis() -
      lastBeat >
      120
    )
    {
      beatDetected =
        true;


      lastBeat =
        millis();
    }
  }


  uint8_t volume =
    (
      muted ||
      !playbackEnabled
    )
    ?
    0
    :
    volumePercent;


  if(volume == 0)
  {
    memset(
      pcm,
      0,
      len * sizeof(int16_t)
    );
  }


  else if(volume < 100)
  {
    for(
      size_t i = 0;
      i < len;
      i++
    )
    {
      int32_t sample =
        pcm[i];


      sample =
        (
          sample *
          volume
        )
        /
        100;


      pcm[i] =
        (int16_t)sample;
    }
  }


  // I2S opera sempre em dois slots; duplicar PCM mono para L/R.
  if (info.nChans == 1) {
    int16_t stereo[512 * 2];
    size_t pos = 0;
    while (pos < len) {
      size_t n = min((size_t)512, len - pos);
      for (size_t j = 0; j < n; ++j) {
        stereo[j * 2] = pcm[pos + j];
        stereo[j * 2 + 1] = pcm[pos + j];
      }
      size_t written = 0;
      i2s_write(I2S_PORT, stereo, n * 2 * sizeof(int16_t), &written, portMAX_DELAY);
      pos += n;
    }
    return;
  }

  size_t bytesWritten = 0;


  i2s_write(
    I2S_PORT,
    pcm,
    len * sizeof(int16_t),
    &bytesWritten,
    portMAX_DELAY
  );
}


// ============================================================
// HELIX
// ============================================================

MP3DecoderHelix mp3(
  audioCallback
);


// ============================================================
// DECODER
// ============================================================

void decodeTask(
  void* param
)
{
  uint8_t temp[2048];


  while(true)
  {
    if(decoderFlushRequested)
    {
      decoderFlushComplete =
        false;


      while(
        xStreamBufferBytesAvailable(
          audioStreamBuffer
        ) > 0
      )
      {
        xStreamBufferReceive(
          audioStreamBuffer,
          temp,
          sizeof(temp),
          0
        );
      }


      i2s_zero_dma_buffer(
        I2S_PORT
      );


      decoderFlushRequested =
        false;


      decoderFlushComplete =
        true;
    }


    size_t received =
      xStreamBufferReceive(
        audioStreamBuffer,
        temp,
        sizeof(temp),
        pdMS_TO_TICKS(100)
      );


    if(received > 0)
    {
      mp3.write(
        temp,
        received
      );


      totalBytesDecoded +=
        received;
    }
  }
}


// ============================================================
// FLUSH
// ============================================================

void requestDecoderFlush()
{
  decoderFlushComplete =
    false;


  decoderFlushRequested =
    true;


  uint32_t start =
    millis();


  while(
    !decoderFlushComplete
    &&
    millis() -
    start <
    800
  )
  {
    vTaskDelay(
      pdMS_TO_TICKS(5)
    );
  }
}


// ============================================================
// BUFFER AUDIO
// ============================================================

bool sendAudioData(
  uint8_t* data,
  size_t len
)
{
  size_t offset = 0;


  while(offset < len)
  {
    if(
      stationChangeRequested
      ||
      !playbackEnabled
    )
    {
      return false;
    }


    size_t sent =
      xStreamBufferSend(
        audioStreamBuffer,
        data + offset,
        len - offset,
        pdMS_TO_TICKS(100)
      );


    if(sent > 0)
    {
      offset += sent;
    }

    else
    {
      vTaskDelay(
        pdMS_TO_TICKS(1)
      );
    }
  }


  return true;
}


// ============================================================
// NETWORK
// ============================================================

void networkTask(
  void* param
)
{
  uint8_t buffer[2048];


  while(true)
  {
    // Wi-Fi primeiro: mesmo pausado, o radio precisa voltar para a
    // rede para o controle web e o display mostrarem o IP.
    if(
      WiFi.status() !=
      WL_CONNECTED
    )
    {
      WiFi.disconnect();


      WiFi.begin(
        WIFI_SSID,
        WIFI_PASSWORD
      );


      uint32_t start =
        millis();


      while(
        WiFi.status() !=
        WL_CONNECTED
        &&
        millis() -
        start <
        15000
      )
      {
        vTaskDelay(
          pdMS_TO_TICKS(500)
        );
      }


      if(
        WiFi.status() !=
        WL_CONNECTED
      )
      {
        strcpy(
          lastError,
          "Falha WiFi"
        );


        reconnectCount++;


        vTaskDelay(
          pdMS_TO_TICKS(3000)
        );


        continue;
      }
    }


    if(!playbackEnabled)
    {
      radioConnected =
        false;

      vTaskDelay(
        pdMS_TO_TICKS(100)
      );

      continue;
    }


    int station =
      requestedStation;


    if(
      station < 0
      ||
      station >= stationCount
    )
    {
      station = 0;

      requestedStation = 0;
    }


    stationChangeRequested =
      false;


    requestDecoderFlush();


    clearMetadata();


    WiFiClientSecure secureClient;


    secureClient.setInsecure();


    HTTPClient http;


    http.setConnectTimeout(
      10000
    );


    http.setTimeout(
      5000
    );


    http.setReuse(
      false
    );


    http.setFollowRedirects(
      HTTPC_STRICT_FOLLOW_REDIRECTS
    );


    const char* headerKeys[] =
    {
      "icy-metaint",
      "content-type"
    };


    http.collectHeaders(
      headerKeys,
      2
    );


    if(
      !http.begin(
        secureClient,
        stations[station].url
      )
    )
    {
      strcpy(
        lastError,
        "Falha http.begin"
      );


      activeStation =
        -1;


      consecutiveFailures++;


      vTaskDelay(
        pdMS_TO_TICKS(1500)
      );


      continue;
    }


    http.addHeader(
      "Icy-MetaData",
      "1"
    );


    int httpCode =
      http.GET();


    if(
      httpCode !=
      HTTP_CODE_OK
    )
    {
      snprintf(
        lastError,
        sizeof(lastError),
        "HTTP %d",
        httpCode
      );


      http.end();


      activeStation =
        -1;


      consecutiveFailures++;


      reconnectCount++;


      if(consecutiveFailures >= 3)
      {
        requestedStation =
          lastGoodStation;


        consecutiveFailures =
          0;
      }


      vTaskDelay(
        pdMS_TO_TICKS(1500)
      );


      continue;
    }


    consecutiveFailures =
      0;


    activeStation =
      station;


    lastGoodStation =
      station;


    radioConnected =
      true;


    strcpy(
      lastError,
      "Nenhum"
    );


    markSettingsDirty();


    WiFiClient* stream =
      http.getStreamPtr();


    int metaInt =
      http.header(
        "icy-metaint"
      ).toInt();


    int bytesUntilMetadata =
      metaInt;


    uint32_t lastData =
      millis();


    while(
      http.connected()
      &&
      WiFi.status() ==
      WL_CONNECTED
      &&
      playbackEnabled
    )
    {
      if(
        stationChangeRequested
        ||
        requestedStation !=
        activeStation
      )
      {
        break;
      }


      int available =
        stream->available();


      if(available <= 0)
      {
        if(
          millis() -
          lastData >
          12000
        )
        {
          strcpy(
            lastError,
            "Timeout stream"
          );


          break;
        }


        vTaskDelay(
          pdMS_TO_TICKS(5)
        );


        continue;
      }


      if(metaInt <= 0)
      {
        int toRead =
          min(
            available,
            (int)sizeof(buffer)
          );


        int n =
          stream->read(
            buffer,
            toRead
          );


        if(n > 0)
        {
          lastData =
            millis();


          lastNetworkDataMs =
            millis();


          totalBytesReceived +=
            n;


          if(
            !sendAudioData(
              buffer,
              n
            )
          )
          {
            break;
          }
        }


        continue;
      }


      if(bytesUntilMetadata > 0)
      {
        int toRead =
          min(
            available,
            (int)sizeof(buffer)
          );


        toRead =
          min(
            toRead,
            bytesUntilMetadata
          );


        int n =
          stream->read(
            buffer,
            toRead
          );


        if(n > 0)
        {
          bytesUntilMetadata -=
            n;


          lastData =
            millis();


          lastNetworkDataMs =
            millis();


          totalBytesReceived +=
            n;


          if(
            !sendAudioData(
              buffer,
              n
            )
          )
          {
            break;
          }
        }


        continue;
      }


      int lengthByte =
        stream->read();


      if(lengthByte < 0)
      {
        vTaskDelay(
          pdMS_TO_TICKS(2)
        );


        continue;
      }


      int metadataLength =
        lengthByte * 16;


      char metadata[512];


      int stored = 0;

      int receivedMeta = 0;


      uint32_t metadataStart =
        millis();


      while(
        receivedMeta <
        metadataLength
        &&
        millis() -
        metadataStart <
        3000
      )
      {
        if(stream->available())
        {
          int c =
            stream->read();


          if(c >= 0)
          {
            if(
              stored <
              (int)sizeof(metadata) - 1
            )
            {
              metadata[stored++] =
                (char)c;
            }


            receivedMeta++;
          }
        }

        else
        {
          vTaskDelay(
            pdMS_TO_TICKS(1)
          );
        }
      }


      metadata[stored] =
        0;


      if(stored > 0)
      {
        processMetadata(
          metadata
        );
      }


      bytesUntilMetadata =
        metaInt;
    }


    radioConnected =
      false;


    stream->stop();


    http.end();


    activeStation =
      -1;


    requestDecoderFlush();


    reconnectCount++;


    vTaskDelay(
      pdMS_TO_TICKS(100)
    );
  }
}


// ============================================================
// NAVEGACAO
// ============================================================

int findNextStation(
  int current,
  int direction
)
{
  if(
    !favoritesOnly
    ||
    favoriteCount() == 0
  )
  {
    int next =
      current +
      direction;


    if(next < 0)
    {
      next =
        stationCount - 1;
    }


    if(next >= stationCount)
    {
      next = 0;
    }


    return next;
  }


  int candidate =
    current;


  for(
    int i = 0;
    i < stationCount;
    i++
  )
  {
    candidate +=
      direction;


    if(candidate < 0)
    {
      candidate =
        stationCount - 1;
    }


    if(candidate >= stationCount)
    {
      candidate = 0;
    }


    if(isFavorite(candidate))
    {
      return candidate;
    }
  }


  return current;
}


// ============================================================
// WEB HANDLERS
// ============================================================

void handleRoot()
{
  server.send_P(
    200,
    "text/html",
    MAIN_page
  );
}


void handleStations()
{
  String json = "[";


  for(
    int i = 0;
    i < stationCount;
    i++
  )
  {
    if(i)
    {
      json += ",";
    }


    json += "{";


    json +=
      "\"id\":" +
      String(i) +
      ",";


    json +=
      "\"name\":\"" +
      String(
        stations[i].name
      ) +
      "\",";


    json +=
      "\"genre\":\"" +
      String(
        stations[i].genre
      ) +
      "\",";


    json +=
      "\"favorite\":" +
      String(
        isFavorite(i)
        ?
        "true"
        :
        "false"
      );


    json += "}";
  }


  json += "]";


  server.send(
    200,
    "application/json",
    json
  );
}



// ============================================================
// DISPLAY LOCAL ES3C28P: ILI9341V 320x240 (landscape)
// Bibliotecas: Adafruit GFX Library e Adafruit ILI9341
// FT6336G compartilha o I2C com o codec ES8311.
// ============================================================
#define LCD_CS 10
#define LCD_DC 46
#define LCD_SCK 12
#define LCD_MOSI 11
#define LCD_MISO 13
#define LCD_BL 45
#define TOUCH_ADDR 0x38
#define TOUCH_RST 18
#define TOUCH_INT 17

Adafruit_ILI9341 tft(&SPI, LCD_DC, LCD_CS, -1);
bool screenReady = false;
bool touchReady = false;
String screenSnapshot = "";
int lastDrawnPage = -1;
uint32_t lastScreenMs = 0;
uint32_t lastTouchMs = 0;
bool touchWasDown = false;
uint32_t lastTouchReleaseMs = 0;
int screenPage = 0; // 0: player; 1: lista de radios
int stationOffset = 0;

// Valores FT6336 em coordenadas fisicas 240x320.
// Rotacao ILI9341(1): transformacao abaixo confirmada em placa real; nao inverter.
bool readTouch(int &x, int &y) {
  if (!touchReady) return false;
  // Consulta I2C por polling. INT pode ser pulso e nao permanecer em LOW.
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
  // ES3C28P: mapeamento landscape (rotation=1), validado em teste na placa.
  // FT6336 raw: X=0..239, Y=0..319; TFT: X=0..319, Y=0..239.
  x = constrain(rawY, 0, 319);
  y = constrain(239 - rawX, 0, 239);
  Serial.printf("[TOUCH] raw=%d,%d -> tela=%d,%d\n", rawX, rawY, x, y);
  return true;
}

void lcdText(int x, int y, const String &value, uint16_t color, int size=2) {
  tft.setTextSize(size);
  tft.setTextColor(color);
  tft.setCursor(x, y);
  tft.print(value);
}

void lcdButton(int x, int y, int w, int h, const char *name, uint16_t bg) {
  tft.fillRoundRect(x, y, w, h, 7, bg);
  tft.drawRoundRect(x, y, w, h, 7, ILI9341_WHITE);
  tft.setTextSize(2);
  tft.setTextColor(ILI9341_WHITE);
  int width = strlen(name)*12;
  tft.setCursor(x+(w-width)/2, y+(h-16)/2);
  tft.print(name);
}

// UI 2.0 - renderizacao por REGIOES: nunca limpa a tela em toques comuns.
// Rolagem de titulo/artista por caracteres (sem canvas e sem alterar o audio).
// A interface apresenta dados pequenos nos 320x240 pixels do ILI9341.
String marqueeWindow(const String &source, uint16_t offset, size_t width) {
  if (source.length() <= width) return source;
  String padded = source + "    ";
  String out;
  out.reserve(width + 1);
  for (size_t i=0; i<width; i++) out += padded[(offset+i)%padded.length()];
  return out;
}

void drawDisplay() {
  if (!screenReady) return;
  static String cached[20];
  static int cachedPage=-1;
  static String lastSong, lastArtist;
  static uint16_t scrollSong=0, scrollArtist=0;
  static uint32_t lastMarqueeMs=0;
  bool changed = (cachedPage != screenPage);
  if (changed) {
    tft.fillScreen(ILI9341_BLACK); // Apenas ao TROCAR DE PAGINA.
    cachedPage=screenPage;
    lastDrawnPage=screenPage;
    for (String &v:cached) v="";
    lastSong=""; lastArtist="";
    scrollSong=scrollArtist=0;
  }
  auto field = [&](int slot, const String &value, int x,int y,int w,int h,uint16_t fg,int sz,uint16_t bg) {
    if (!changed && cached[slot]==value) return;
    cached[slot]=value;
    tft.fillRect(x,y,w,h,bg);
    lcdText(x,y,value,fg,sz);
  };
  auto button = [&](int slot,const String &label,int x,int y,int w,int h,uint16_t bg) {
    String key=label+":"+String(bg);
    if (!changed && cached[slot]==key) return;
    cached[slot]=key;
    lcdButton(x,y,w,h,label.c_str(),bg);
  };
  if (changed) tft.fillRect(0,0,320,33,ILI9341_NAVY);
  bool online=WiFi.status()==WL_CONNECTED;
  field(0,screenPage==0?"INTERNET RADIO":"ESTACOES",7,5,182,20,ILI9341_WHITE,2,ILI9341_NAVY);
  field(1,online?"WiFi OK":"OFFLINE",263,3,57,11,online?ILI9341_GREEN:ILI9341_ORANGE,1,ILI9341_NAVY);
  field(2,online?WiFi.localIP().toString():"Sem conexao",194,19,126,11,ILI9341_WHITE,1,ILI9341_NAVY);
  if (screenPage==0) {
    int st=constrain((int)requestedStation,0,stationCount-1);
    String name=stations[st].name;
    if (name.length()>24) name=name.substring(0,24);
    field(3,name,9,39,303,19,ILI9341_GREEN,2,ILI9341_BLACK);
    field(4,String(stations[st].genre),9,62,303,11,0xC618,1,ILI9341_BLACK);
    char ar[96],tr[160];
    portENTER_CRITICAL(&metadataMux);
    strncpy(ar,currentArtist,sizeof(ar)); ar[sizeof(ar)-1]=0;
    strncpy(tr,currentTitle,sizeof(tr)); tr[sizeof(tr)-1]=0;
    portEXIT_CRITICAL(&metadataMux);
    String song=String(tr), artist=String(ar);
    if(song!=lastSong){lastSong=song;scrollSong=0;}
    if(artist!=lastArtist){lastArtist=artist;scrollArtist=0;}
    if(millis()-lastMarqueeMs>=350){lastMarqueeMs=millis();++scrollSong;++scrollArtist;}
    field(5,marqueeWindow(song.length()?song:"---",scrollSong,48),9,79,302,11,ILI9341_YELLOW,1,ILI9341_BLACK);
    field(6,marqueeWindow(artist.length()?artist:"---",scrollArtist,48),9,94,302,11,ILI9341_WHITE,1,ILI9341_BLACK);
    field(7,radioConnected?"ON AIR":"CONECTANDO",9,113,124,11,radioConnected?ILI9341_GREEN:ILI9341_ORANGE,1,ILI9341_BLACK);
    field(8,String("VOL ")+String((int)volumePercent)+"%",237,113,74,11,ILI9341_CYAN,1,ILI9341_BLACK);
    // Barra de volume: regiao propria, so redesenhada quando o valor muda.
    String vol=String((int)volumePercent);
    if(changed || cached[16]!=vol) {
      cached[16]=vol;
      tft.fillRect(8,132,304,22,ILI9341_BLACK);
      tft.fillRoundRect(10,138,300,10,4,0x4208);
      int fill=(296*(int)volumePercent)/100;
      if(fill>0) tft.fillRoundRect(12,140,fill,6,3,ILI9341_CYAN);
      int px=12+(296*(int)volumePercent)/100;
      tft.fillCircle(constrain(px,12,308),143,7,ILI9341_WHITE);
    }
    button(9,"<",8,160,70,34,ILI9341_BLUE);
    button(10,playbackEnabled?"PAUSE":"PLAY",85,160,150,34,ILI9341_DARKCYAN);
    button(11,">",242,160,70,34,ILI9341_BLUE);
    button(12,"VOL-",8,200,70,33,ILI9341_MAROON);
    button(13,"VOL+",85,200,70,33,ILI9341_MAROON);
    button(14,isFavorite(st)?"FAV*":"FAV",162,200,70,33,ILI9341_OLIVE);
    button(15,"LIST",239,200,73,33,ILI9341_DARKGREEN);
  } else {
    stationOffset=constrain(stationOffset,0,max(0,stationCount-4));
    for(int i=0;i<4;i++) {
      int id=stationOffset+i;
      String row=id<stationCount ? String(id)+":"+String(stations[id].name)+":"+String(isFavorite(id))+":"+String((int)requestedStation==id) : "";
      if(changed || cached[3+i]!=row) {
        cached[3+i]=row;
        int y=37+i*39;
        tft.fillRect(7,y,306,36,ILI9341_BLACK);
        if(id<stationCount) {
          bool active=(int)requestedStation==id;
          tft.fillRoundRect(7,y,306,35,5,active?ILI9341_DARKGREEN:0x2945);
          String label=String(id+1)+"  "+String(stations[id].name);
          if(label.length()>22) label=label.substring(0,22);
          lcdText(13,y+9,label,ILI9341_WHITE,2);
          if(isFavorite(id)) lcdText(293,y+9,"*",ILI9341_YELLOW,2);
        }
      }
    }
    button(9,"UP",8,198,97,34,ILI9341_BLUE);
    button(10,"DOWN",111,198,97,34,ILI9341_BLUE);
    button(11,"BACK",214,198,98,34,ILI9341_DARKGREEN);
  }
}

void initDisplay() {
  pinMode(LCD_BL,OUTPUT);
  digitalWrite(LCD_BL,LOW);
  SPI.begin(LCD_SCK,LCD_MISO,LCD_MOSI,LCD_CS);
  tft.begin(40000000);
  tft.setRotation(1);
  screenReady = true;
  digitalWrite(LCD_BL,HIGH);
  pinMode(TOUCH_RST,OUTPUT);
  pinMode(TOUCH_INT,INPUT_PULLUP);
  digitalWrite(TOUCH_RST,LOW);
  delay(20);
  digitalWrite(TOUCH_RST,HIGH);
  delay(200);
  Wire.beginTransmission(TOUCH_ADDR);
  touchReady = Wire.endTransmission()==0;
  Serial.printf("[LCD] ILI9341 pronto; FT6336: %s\n",touchReady?"OK":"nao detectado");
  drawDisplay();
}

void updateDisplayTouch() {
  if (!screenReady) return;
  uint32_t now = millis();
  int x = -1, y = -1;
  bool down = readTouch(x, y);

  // Disparo somente na transicao solto -> pressionado, com debounce.
  // Isto evita que segurar o dedo repita troca de estacao/volume.
  if (!down) {
    if (touchWasDown) lastTouchReleaseMs = now;
    touchWasDown = false;
  } else if (!touchWasDown) {
    touchWasDown = true;
    if (now - lastTouchMs >= 180 && now - lastTouchReleaseMs >= 70) {
      lastTouchMs = now;
      bool acted = false;
      Serial.printf("[TOUCH] pagina=%d x=%d y=%d\n", screenPage, x, y);
      if (screenPage == 0) {
        // Barra de volume por toque: x=12..308, y=130..157.
        if (y >= 130 && y < 158 && x >= 8 && x <= 312) {
          volumePercent = constrain(((x-12)*100+148)/296, 0, 100);
          markSettingsDirty(); acted = true;
        } else if (y >= 160 && y < 195) {
          if (x >= 8 && x < 78) {
            requestedStation = findNextStation(requestedStation,-1);
            stationChangeRequested = true; markSettingsDirty(); acted = true;
          } else if (x >= 85 && x < 235) {
            playbackEnabled = !playbackEnabled;
            stationChangeRequested = true;
            if (!playbackEnabled) requestDecoderFlush();
            acted = true;
          } else if (x >= 242 && x < 312) {
            requestedStation = findNextStation(requestedStation,1);
            stationChangeRequested = true; markSettingsDirty(); acted = true;
          }
        } else if (y >= 200 && y < 234) {
          if (x >= 8 && x < 78) {
            volumePercent = max(0,(int)volumePercent-5);
            markSettingsDirty(); acted = true;
          } else if (x >= 85 && x < 155) {
            volumePercent = min(100,(int)volumePercent+5);
            markSettingsDirty(); acted = true;
          } else if (x >= 162 && x < 232) {
            int id = constrain((int)requestedStation,0,stationCount-1);
            if (!toggleFavoriteStation(id)) {
              Serial.println("[FAV] Limite de favoritos atingido");
            }
            acted = true;
          } else if (x >= 239 && x < 312) {
            screenPage=1;
            stationOffset=max(0,(int)requestedStation-1);
            acted = true;
          }
        }
      } else {
        if (y >= 36 && y < 191 && x >= 7 && x < 313) {
          int index=(y-36)/39;
          int id=stationOffset+index;
          if(id>=0 && id<stationCount) {
            requestedStation=id; stationChangeRequested=true;
            markSettingsDirty(); screenPage=0; acted=true;
          }
        } else if (y >= 198 && y < 232) {
          if(x>=8 && x<105) {stationOffset=max(0,stationOffset-4);acted=true;}
          else if(x>=111 && x<208) {stationOffset=min(max(0,stationCount-4),stationOffset+4);acted=true;}
          else if(x>=214 && x<312) {screenPage=0;acted=true;}
        }
      }
      if (acted) {
        Serial.println("[TOUCH] Acao executada");
        screenSnapshot = "";
        drawDisplay();
        lastScreenMs=now;
      } else {
        Serial.println("[TOUCH] Fora dos botoes - nenhuma acao");
      }
    }
  }
  if (now-lastScreenMs >= 500) {
    lastScreenMs = now;
    char artist[96], song[160];
    portENTER_CRITICAL(&metadataMux);
    strncpy(artist, currentArtist, sizeof(artist)); artist[sizeof(artist)-1] = 0;
    strncpy(song, currentTitle, sizeof(song)); song[sizeof(song)-1] = 0;
    portEXIT_CRITICAL(&metadataMux);
    String snapshot = String(screenPage) + ":" + String(stationOffset) + ":" +
      String((int)requestedStation) + ":" + String((int)volumePercent) + ":" +
      String(playbackEnabled) + ":" + String(radioConnected) + ":" +
      String(WiFi.status()) + ":" + WiFi.localIP().toString() + ":" +
      String((uint32_t)(favoriteMask >> 32)) + ":" +
      String((uint32_t)favoriteMask) + ":" + String(song) + ":" + String(artist);
    if (snapshot != screenSnapshot) screenSnapshot = snapshot;
    // O cache de campos evita repinturas; chamado tambem para rolagem.
    drawDisplay();
  }
}

// Aceita somente inteiro decimal estrito dentro da faixa.
// Texto invalido NAO vira zero silenciosamente.
bool parseStrictInt(
  const char* text,
  int minValue,
  int maxValue,
  int &outValue
)
{
  if(!text || !*text)
  {
    return false;
  }

  bool negative = false;

  if(*text == '-')
  {
    negative = true;
    text++;

    if(!*text)
    {
      return false;
    }
  }

  long value = 0;

  while(*text)
  {
    if(*text < '0' || *text > '9')
    {
      return false;
    }

    value = value * 10 + (*text - '0');

    if(value > 1000000L)
    {
      return false;
    }

    text++;
  }

  if(negative)
  {
    value = -value;
  }

  if(value < minValue || value > maxValue)
  {
    return false;
  }

  outValue = (int)value;
  return true;
}


bool parseIntArg(
  const char* name,
  int minValue,
  int maxValue,
  int &outValue
)
{
  if(!server.hasArg(name))
  {
    return false;
  }

  String text = server.arg(name);

  return parseStrictInt(
    text.c_str(),
    minValue,
    maxValue,
    outValue
  );
}


// value opcional 0/1: presente precisa ser valido; ausente mantem
// compatibilidade com o comportamento antigo de alternar.
bool parseOptionalBoolArg(
  const char* name,
  bool &outValue,
  bool &present
)
{
  present = server.hasArg(name);

  if(!present)
  {
    return true;
  }

  int value = 0;

  if(!parseIntArg(name, 0, 1, value))
  {
    return false;
  }

  outValue = value != 0;
  return true;
}


void sendInvalidArg()
{
  server.send(
    400,
    "text/plain",
    "Argumento invalido"
  );
}


void handleStation()
{
  int id = 0;

  if(!parseIntArg("id", 0, stationCount - 1, id))
  {
    sendInvalidArg();
    return;
  }

  requestedStation =
    id;


  stationChangeRequested =
    true;


  markSettingsDirty();


  server.send(
    200,
    "text/plain",
    "OK"
  );
}


void handleNavigate()
{
  int direction = 0;

  if(
    !parseIntArg("dir", -1, 1, direction)
    ||
    direction == 0
  )
  {
    sendInvalidArg();
    return;
  }

  requestedStation =
    findNextStation(
      requestedStation,
      direction
    );


  stationChangeRequested =
    true;


  markSettingsDirty();


  server.send(
    200,
    "text/plain",
    "OK"
  );
}


// ============================================================
// FAVORITOS 64 BITS
// ============================================================

void handleFavorite()
{
  int id = 0;

  if(!parseIntArg("id", 0, stationCount - 1, id))
  {
    sendInvalidArg();
    return;
  }

  bool desired = false;
  bool present = false;

  if(!parseOptionalBoolArg("value", desired, present))
  {
    sendInvalidArg();
    return;
  }

  bool ok = present
    ? setFavorite(id, desired)
    : toggleFavoriteStation(id);

  if(!ok)
  {
    server.send(
      409,
      "text/plain",
      "Maximo de favoritos atingido"
    );

    return;
  }

  server.send(
    200,
    "text/plain",
    "OK"
  );
}


void handleFavoritesMode()
{
  int value = 0;

  if(!parseIntArg("value", 0, 1, value))
  {
    sendInvalidArg();
    return;
  }

  favoritesOnly =
    value != 0;

  markSettingsDirty();

  server.send(
    200,
    "text/plain",
    "OK"
  );
}


void handlePlayback()
{
  bool desired = false;
  bool present = false;

  if(!parseOptionalBoolArg("value", desired, present))
  {
    sendInvalidArg();
    return;
  }

  bool newState = present
    ? desired
    : !playbackEnabled;

  // Repetir o mesmo comando nao reconecta a radio a toa.
  if(newState != playbackEnabled)
  {
    playbackEnabled =
      newState;

    stationChangeRequested =
      true;

    if(!playbackEnabled)
    {
      requestDecoderFlush();
    }
  }

  server.send(
    200,
    "text/plain",
    "OK"
  );
}


void handleMute()
{
  bool desired = false;
  bool present = false;

  if(!parseOptionalBoolArg("value", desired, present))
  {
    sendInvalidArg();
    return;
  }

  muted = present
    ? desired
    : !muted;

  markSettingsDirty();

  server.send(
    200,
    "text/plain",
    "OK"
  );
}


void handleVolume()
{
  int value = 0;

  if(!parseIntArg("value", 0, 100, value))
  {
    sendInvalidArg();
    return;
  }

  volumePercent =
    value;

  markSettingsDirty();

  server.send(
    200,
    "text/plain",
    "OK"
  );
}


void handleRgbIntensity()
{
  int value = 0;

  if(!parseIntArg("value", 0, 100, value))
  {
    sendInvalidArg();
    return;
  }

  rgbIntensityPercent =
    value;

  markSettingsDirty();

  server.send(
    200,
    "text/plain",
    "OK"
  );
}


void handleRgbMode()
{
  int value = 0;

  if(!parseIntArg("value", 0, 3, value))
  {
    sendInvalidArg();
    return;
  }

  rgbMode =
    value;

  markSettingsDirty();

  server.send(
    200,
    "text/plain",
    "OK"
  );
}


// ============================================================
// STATUS
// ============================================================

void handleStatus()
{
  size_t bufferUsed =
    xStreamBufferBytesAvailable(
      audioStreamBuffer
    );


  int bufferPercent =
    (
      bufferUsed *
      100
    )
    /
    AUDIO_BUFFER_SIZE;


  int displayStation =
    (
      activeStation >= 0
      &&
      activeStation <
      stationCount
    )
    ?
    activeStation
    :
    requestedStation;


  char artist[96];

  char title[160];


  portENTER_CRITICAL(
    &metadataMux
  );


  strncpy(
    artist,
    currentArtist,
    sizeof(artist)
  );


  artist[
    sizeof(artist) - 1
  ] = 0;


  strncpy(
    title,
    currentTitle,
    sizeof(title)
  );


  title[
    sizeof(title) - 1
  ] = 0;


  portEXIT_CRITICAL(
    &metadataMux
  );


  String json = "{";


  json +=
    "\"wifi\":\"" +
    String(
      WiFi.status() ==
      WL_CONNECTED
      ?
      "CONECTADO"
      :
      "DESCONECTADO"
    ) +
    "\",";


  json +=
    "\"radio\":" +
    String(
      radioConnected
      ?
      "true"
      :
      "false"
    ) +
    ",";


  json +=
    "\"playback\":" +
    String(
      playbackEnabled
      ?
      "true"
      :
      "false"
    ) +
    ",";


  json +=
    "\"muted\":" +
    String(
      muted
      ?
      "true"
      :
      "false"
    ) +
    ",";


  json +=
    "\"favoritesOnly\":" +
    String(
      favoritesOnly
      ?
      "true"
      :
      "false"
    ) +
    ",";


  json +=
    "\"requestedStation\":" +
    String(
      requestedStation
    ) +
    ",";


  json +=
    "\"stationCount\":" +
    String(
      stationCount
    ) +
    ",";


  json +=
    "\"station\":\"" +
    String(
      stations[
        displayStation
      ].name
    ) +
    "\",";


  json +=
    "\"genre\":\"" +
    String(
      stations[
        displayStation
      ].genre
    ) +
    "\",";


  json +=
    "\"artist\":\"" +
    jsonEscape(
      artist
    ) +
    "\",";


  json +=
    "\"title\":\"" +
    jsonEscape(
      title
    ) +
    "\",";


  json +=
    "\"volume\":" +
    String(
      volumePercent
    ) +
    ",";


  json +=
    "\"rgbIntensity\":" +
    String(
      rgbIntensityPercent
    ) +
    ",";


  json +=
    "\"rgbMode\":" +
    String(
      rgbMode
    ) +
    ",";


  json +=
    "\"rssi\":" +
    String(
      WiFi.RSSI()
    ) +
    ",";


  json +=
    "\"sampleRate\":" +
    String(
      currentSampleRate
    ) +
    ",";


  json +=
    "\"channels\":" +
    String(
      currentChannels
    ) +
    ",";


  json +=
    "\"bitrate\":" +
    String(
      currentBitrate
    ) +
    ",";


  json +=
    "\"audioLevel\":" +
    String(
      (
        (uint16_t)
        audioLevel *
        100
      )
      /
      255
    ) +
    ",";


  json +=
    "\"bassLevel\":" +
    String(
      (
        (uint16_t)
        bassLevel *
        100
      )
      /
      255
    ) +
    ",";


  json +=
    "\"bufferPercent\":" +
    String(
      bufferPercent
    ) +
    ",";


  json +=
    "\"reconnects\":" +
    String(
      reconnectCount
    ) +
    ",";


  json +=
    "\"heap\":" +
    String(
      ESP.getFreeHeap()
    ) +
    ",";


  json +=
    "\"lastError\":\"" +
    jsonEscape(
      lastError
    ) +
    "\"";


  json += "}";


  server.send(
    200,
    "application/json",
    json
  );
}



// ============================================================
// MQTT - CONTROLE REMOTO (revisao 1.5)
// ============================================================
//
// A placa conecta PARA FORA, num broker na nuvem (HiveMQ Cloud),
// com TLS validado na porta 8883. Nada de abrir porta no roteador:
// quem esta fora publica comandos no broker e a placa, que ja esta
// conectada nele, recebe.
//
// Topicos (prefixo configuravel no secrets.h):
//   <prefixo>/cmd          comandos (a placa assina)
//   <prefixo>/state        estado JSON retido (a placa publica)
//   <prefixo>/availability "online"/"offline" retido (Last Will)
//
// AULA DE FILAS: o callback MQTT roda na mqttTask e NUNCA chama
// funcao de UI/audio/estado. Ele so interpreta o texto, valida e
// enfileira um MqttCommand. Quem aplica e o loop(), pelos mesmos
// caminhos que os handlers web e o touch ja usam. Assim, nenhum
// estado compartilhado e tocado de duas tarefas ao mesmo tempo
// alem do que ja existia na revisao 1.4.
//
// Comandos (texto simples, explicitos, sem toggle cego):
//   volume=0..100   station=1..33   next   prev
//   play=0/1        mute=0/1        favorite=0/1
//   rgb=0..100      rgb_mode=0..3   status
// Publicar SEM retained: comando retido seria reentregue pelo
// broker a cada reconexao da placa.

// CA raiz do Let's Encrypt (HiveMQ Cloud usa certificado dele).
// Fonte oficial: https://letsencrypt.org/certs/isrgrootx1.pem
// SHA-256: 96:BC:EC:06:26:49:76:F3:74:60:77:9A:CF:28:C5:A7:
//          CF:E8:A3:C0:AA:E1:1A:8F:FC:EE:05:C0:BD:DF:08:C6
// Valida ate 2035; o certificado do broker renova sozinho.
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

// [MQTT-PARSER-BEGIN]
enum MqttCommandType : uint8_t {
  MQTT_CMD_NONE = 0,
  MQTT_CMD_VOLUME,
  MQTT_CMD_STATION,
  MQTT_CMD_NEXT,
  MQTT_CMD_PREV,
  MQTT_CMD_PLAY,
  MQTT_CMD_MUTE,
  MQTT_CMD_FAVORITE,
  MQTT_CMD_RGB,
  MQTT_CMD_RGB_MODE,
  MQTT_CMD_STATUS
};

struct MqttCommand
{
  uint8_t type;
  int value;
};

// Comparacao sem diferenciar maiusculas, trecho [begin, end).
static bool mqttKeyEquals(
  const char* begin,
  const char* end,
  const char* key
)
{
  while(begin < end && *key)
  {
    char a = *begin++;
    char b = *key++;

    if(a >= 'A' && a <= 'Z')
    {
      a += 'a' - 'A';
    }

    if(b >= 'A' && b <= 'Z')
    {
      b += 'a' - 'A';
    }

    if(a != b)
    {
      return false;
    }
  }

  return begin == end && *key == 0;
}

// Interpreta um comando de texto. Retorna false para qualquer
// coisa fora do formato: comando invalido e ignorado, nunca
// vira zero nem acao errada (mesmo espirito do parseStrictInt).
// Espacos nas pontas e ao redor do '=' sao tolerados.
static bool parseMqttCommand(
  const char* text,
  int totalStations,
  MqttCommand &out
)
{
  out.type = MQTT_CMD_NONE;
  out.value = 0;

  if(!text)
  {
    return false;
  }

  const char* begin = text;

  while(*begin == ' ' || *begin == '\t')
  {
    begin++;
  }

  const char* end = begin + strlen(begin);

  while(end > begin &&
        (end[-1] == ' ' || end[-1] == '\t' ||
         end[-1] == '\r' || end[-1] == '\n'))
  {
    end--;
  }

  if(end == begin)
  {
    return false;
  }

  // Comandos sem valor.
  if(mqttKeyEquals(begin, end, "next"))
  {
    out.type = MQTT_CMD_NEXT;
    return true;
  }

  if(mqttKeyEquals(begin, end, "prev"))
  {
    out.type = MQTT_CMD_PREV;
    return true;
  }

  if(mqttKeyEquals(begin, end, "status"))
  {
    out.type = MQTT_CMD_STATUS;
    return true;
  }

  // Comandos chave=valor: um unico '=' separando.
  const char* eq = NULL;

  for(const char* p = begin; p < end; p++)
  {
    if(*p == '=')
    {
      if(eq)
      {
        return false;
      }

      eq = p;
    }
  }

  if(!eq)
  {
    return false;
  }

  const char* keyEnd = eq;

  while(keyEnd > begin &&
        (keyEnd[-1] == ' ' || keyEnd[-1] == '\t'))
  {
    keyEnd--;
  }

  const char* valueBegin = eq + 1;

  while(valueBegin < end &&
        (*valueBegin == ' ' || *valueBegin == '\t'))
  {
    valueBegin++;
  }

  if(keyEnd == begin || valueBegin == end)
  {
    return false;
  }

  // Valor precisa caber num buffer pequeno e ser inteiro estrito.
  char valueText[16];

  size_t valueLen = (size_t)(end - valueBegin);

  if(valueLen >= sizeof(valueText))
  {
    return false;
  }

  memcpy(valueText, valueBegin, valueLen);
  valueText[valueLen] = 0;

  struct MqttKeyRange
  {
    const char* key;
    uint8_t type;
    int minValue;
    int maxValue;
  };

  const MqttKeyRange ranges[] = {
    { "volume",   MQTT_CMD_VOLUME,   0, 100 },
    { "station",  MQTT_CMD_STATION,  1, totalStations },
    { "play",     MQTT_CMD_PLAY,     0, 1 },
    { "mute",     MQTT_CMD_MUTE,     0, 1 },
    { "favorite", MQTT_CMD_FAVORITE, 0, 1 },
    { "rgb",      MQTT_CMD_RGB,      0, 100 },
    { "rgb_mode", MQTT_CMD_RGB_MODE, 0, 3 }
  };

  for(size_t i = 0;
      i < sizeof(ranges) / sizeof(ranges[0]);
      i++)
  {
    if(mqttKeyEquals(begin, keyEnd, ranges[i].key))
    {
      int value = 0;

      if(!parseStrictInt(
           valueText,
           ranges[i].minValue,
           ranges[i].maxValue,
           value
         ))
      {
        return false;
      }

      out.type = ranges[i].type;
      out.value = value;
      return true;
    }
  }

  return false;
}
// [MQTT-PARSER-END]

static QueueHandle_t mqttCommandQueue = NULL;
static WiFiClientSecure mqttTlsClient;
static PubSubClient mqttClient(mqttTlsClient);

static char mqttCmdTopic[96] = "";
static char mqttStateTopic[96] = "";
static char mqttAvailabilityTopic[96] = "";

// loop() pede republicacao imediata do estado por esta flag;
// quem publica e sempre a mqttTask (dona do cliente MQTT).
static volatile bool mqttForceStatePublish = false;

static bool mqttConfigured()
{
  return MQTT_HOST[0] != 0 &&
         strcmp(MQTT_HOST, "CONFIGURE_SEU_BROKER") != 0;
}

// Callback da PubSubClient: roda na mqttTask. So valida e
// enfileira; aplicar e trabalho do loop().
static void mqttCallback(
  char* topic,
  uint8_t* payload,
  unsigned int length
)
{
  (void)topic;

  char text[64];

  if(length >= sizeof(text))
  {
    Serial.println("[MQTT] Comando longo demais; ignorado");
    return;
  }

  memcpy(text, payload, length);
  text[length] = 0;

  MqttCommand cmd;

  if(!parseMqttCommand(text, stationCount, cmd))
  {
    Serial.print("[MQTT] Comando invalido ignorado: ");
    Serial.println(text);
    return;
  }

  if(mqttCommandQueue == NULL ||
     xQueueSend(mqttCommandQueue, &cmd, 0) != pdTRUE)
  {
    Serial.println("[MQTT] Fila de comandos cheia; comando perdido");
  }
}

// Aplica um comando ja validado. Roda no loop(), espelhando os
// handlers web (mesmas variaveis, mesmas funcoes, mesmo
// markSettingsDirty). Nenhuma logica nova de audio aqui.
static void applyMqttCommand(
  const MqttCommand &cmd
)
{
  switch(cmd.type)
  {
    case MQTT_CMD_VOLUME:
      volumePercent = (uint8_t)cmd.value;
      markSettingsDirty();
      break;

    case MQTT_CMD_STATION:
      // Comando e 1-based, como o "20 / 33" da tela.
      requestedStation = cmd.value - 1;
      stationChangeRequested = true;
      markSettingsDirty();
      break;

    case MQTT_CMD_NEXT:
      requestedStation =
        findNextStation(requestedStation, 1);
      stationChangeRequested = true;
      markSettingsDirty();
      break;

    case MQTT_CMD_PREV:
      requestedStation =
        findNextStation(requestedStation, -1);
      stationChangeRequested = true;
      markSettingsDirty();
      break;

    case MQTT_CMD_PLAY:
      // Repetir o mesmo estado nao reconecta a radio a toa.
      if((cmd.value != 0) != playbackEnabled)
      {
        playbackEnabled = cmd.value != 0;
        stationChangeRequested = true;

        if(!playbackEnabled)
        {
          requestDecoderFlush();
        }
      }
      break;

    case MQTT_CMD_MUTE:
      muted = cmd.value != 0;
      markSettingsDirty();
      break;

    case MQTT_CMD_FAVORITE:
    {
      int id =
        (activeStation >= 0 && activeStation < stationCount)
        ? activeStation
        : requestedStation;

      if(!setFavorite(id, cmd.value != 0))
      {
        Serial.println(
          "[MQTT] Favorito recusado: limite de favoritos"
        );
      }
      break;
    }

    case MQTT_CMD_RGB:
      rgbIntensityPercent = (uint8_t)cmd.value;
      markSettingsDirty();
      break;

    case MQTT_CMD_RGB_MODE:
      rgbMode = (uint8_t)cmd.value;
      markSettingsDirty();
      break;

    case MQTT_CMD_STATUS:
    default:
      break;
  }

  // Estado novo vai para o broker na proxima volta da mqttTask.
  mqttForceStatePublish = true;
}

// Chamado a cada volta do loop(): drena a fila sem bloquear.
static void processMqttCommands()
{
  if(mqttCommandQueue == NULL)
  {
    return;
  }

  MqttCommand cmd;

  while(xQueueReceive(mqttCommandQueue, &cmd, 0) == pdTRUE)
  {
    applyMqttCommand(cmd);
  }
}

// Foto do estado para detectar mudanca sem publicar a cada volta.
// bufferPercent fica fora da comparacao (muda o tempo todo);
// ele e atualizado no heartbeat.
struct MqttStateSnapshot
{
  int station;
  int volume;
  bool playing;
  bool muted;
  bool favorite;
  bool favoritesOnly;
  bool radioConnected;
  int rgbMode;
  int rgbIntensity;
  char artist[96];
  char title[160];
};

static MqttStateSnapshot mqttLastSnapshot;
static bool mqttSnapshotValid = false;
static uint32_t mqttLastPublishMs = 0;

static int mqttDisplayStation()
{
  return
    (activeStation >= 0 && activeStation < stationCount)
    ? activeStation
    : requestedStation;
}

static void mqttTakeSnapshot(
  MqttStateSnapshot &snap
)
{
  snap.station = mqttDisplayStation();
  snap.volume = volumePercent;
  snap.playing = playbackEnabled;
  snap.muted = muted;
  snap.favorite = isFavorite(snap.station);
  snap.favoritesOnly = favoritesOnly;
  snap.radioConnected = radioConnected;
  snap.rgbMode = rgbMode;
  snap.rgbIntensity = rgbIntensityPercent;

  portENTER_CRITICAL(&metadataMux);

  strncpy(snap.artist, currentArtist, sizeof(snap.artist));
  snap.artist[sizeof(snap.artist) - 1] = 0;

  strncpy(snap.title, currentTitle, sizeof(snap.title));
  snap.title[sizeof(snap.title) - 1] = 0;

  portEXIT_CRITICAL(&metadataMux);
}

static bool mqttSnapshotChanged(
  const MqttStateSnapshot &snap
)
{
  if(!mqttSnapshotValid)
  {
    return true;
  }

  return
    snap.station != mqttLastSnapshot.station ||
    snap.volume != mqttLastSnapshot.volume ||
    snap.playing != mqttLastSnapshot.playing ||
    snap.muted != mqttLastSnapshot.muted ||
    snap.favorite != mqttLastSnapshot.favorite ||
    snap.favoritesOnly != mqttLastSnapshot.favoritesOnly ||
    snap.radioConnected != mqttLastSnapshot.radioConnected ||
    snap.rgbMode != mqttLastSnapshot.rgbMode ||
    snap.rgbIntensity != mqttLastSnapshot.rgbIntensity ||
    strcmp(snap.artist, mqttLastSnapshot.artist) != 0 ||
    strcmp(snap.title, mqttLastSnapshot.title) != 0;
}

// Publica o estado retido se mudou, se foi forcado ou como
// heartbeat a cada 15 s. Roda so na mqttTask.
static void mqttMaybePublishState()
{
  if(!mqttClient.connected())
  {
    return;
  }

  uint32_t now = millis();
  bool heartbeat =
    now - mqttLastPublishMs >= 15000;
  bool force = mqttForceStatePublish;

  MqttStateSnapshot snap;
  mqttTakeSnapshot(snap);

  if(!force && !heartbeat && !mqttSnapshotChanged(snap))
  {
    return;
  }

  mqttForceStatePublish = false;

  size_t bufferUsed =
    xStreamBufferBytesAvailable(audioStreamBuffer);

  int bufferPercent =
    (int)((bufferUsed * 100) / AUDIO_BUFFER_SIZE);

  String json;
  json.reserve(640);

  json += "{\"station\":";
  json += String(snap.station + 1);
  json += ",\"stationCount\":";
  json += String(stationCount);
  json += ",\"name\":\"";
  json += jsonEscape(stations[snap.station].name);
  json += "\",\"genre\":\"";
  json += jsonEscape(stations[snap.station].genre);
  json += "\",\"artist\":\"";
  json += jsonEscape(snap.artist);
  json += "\",\"title\":\"";
  json += jsonEscape(snap.title);
  json += "\",\"volume\":";
  json += String(snap.volume);
  json += ",\"playing\":";
  json += snap.playing ? "true" : "false";
  json += ",\"muted\":";
  json += snap.muted ? "true" : "false";
  json += ",\"favorite\":";
  json += snap.favorite ? "true" : "false";
  json += ",\"favoritesOnly\":";
  json += snap.favoritesOnly ? "true" : "false";
  json += ",\"radioConnected\":";
  json += snap.radioConnected ? "true" : "false";
  json += ",\"bufferPercent\":";
  json += String(bufferPercent);
  json += ",\"rgbMode\":";
  json += String(snap.rgbMode);
  json += ",\"rgbIntensity\":";
  json += String(snap.rgbIntensity);
  json += ",\"ip\":\"";
  json += WiFi.localIP().toString();
  json += "\",\"heap\":";
  json += String(ESP.getFreeHeap());
  json += "}";

  if(mqttClient.publish(
       mqttStateTopic,
       json.c_str(),
       true
     ))
  {
    mqttLastSnapshot = snap;
    mqttSnapshotValid = true;
    mqttLastPublishMs = now;
  }
}

static void mqttLogDiagnostics(
  const char* when
)
{
  Serial.print("[MQTT] ");
  Serial.print(when);
  Serial.print(" | heap livre: ");
  Serial.print(ESP.getFreeHeap());
  Serial.print(" | heap minimo: ");
  Serial.print(ESP.getMinFreeHeap());
  Serial.print(" | folga stack mqttTask: ");
  Serial.print(
    uxTaskGetStackHighWaterMark(NULL) * sizeof(StackType_t)
  );
  Serial.println(" bytes");
}

// Tarefa do MQTT: nucleo 0, prioridade 1 (abaixo da networkTask,
// que e quem alimenta o audio). Stack de 16384: o handshake TLS
// do mbedtls e a parte pesada; a folga real aparece no log de
// diagnostico para ajustar depois do teste na placa.
static void mqttTask(
  void* parameter
)
{
  (void)parameter;

  uint32_t backoffMs = 5000;
  uint32_t nextAttemptMs = 0;
  uint32_t lastDiagMs = 0;
  bool ntpStarted = false;
  bool wasConnected = false;

  for(;;)
  {
    if(WiFi.status() != WL_CONNECTED)
    {
      wasConnected = false;
      vTaskDelay(pdMS_TO_TICKS(1000));
      continue;
    }

    // TLS valida a data do certificado: sem relogio certo, a
    // conexao falha. NTP uma vez, espera sincronizar.
    if(!ntpStarted)
    {
      configTime(0, 0, "pool.ntp.org", "time.nist.gov");
      ntpStarted = true;
    }

    if(time(NULL) < 1700000000)
    {
      vTaskDelay(pdMS_TO_TICKS(500));
      continue;
    }

    if(!mqttClient.connected())
    {
      wasConnected = false;

      if((int32_t)(millis() - nextAttemptMs) < 0)
      {
        vTaskDelay(pdMS_TO_TICKS(250));
        continue;
      }

      // clientId unico derivado do MAC: duas placas (ou uma
      // reconexao fantasma) nao se derrubam no broker.
      uint8_t mac[6];
      WiFi.macAddress(mac);

      char clientId[32];
      snprintf(
        clientId,
        sizeof(clientId),
        "esp32-radio-%02x%02x%02x",
        mac[3], mac[4], mac[5]
      );

      bool ok;

      if(MQTT_USERNAME[0] != 0)
      {
        ok = mqttClient.connect(
          clientId,
          MQTT_USERNAME,
          MQTT_PASSWORD,
          mqttAvailabilityTopic,
          1,        // QoS do Last Will
          true,     // retained
          "offline"
        );
      }
      else
      {
        ok = mqttClient.connect(
          clientId,
          mqttAvailabilityTopic,
          1,
          true,
          "offline"
        );
      }

      if(ok)
      {
        Serial.print("[MQTT] Conectado em ");
        Serial.print(MQTT_HOST);
        Serial.print(":");
        Serial.println(MQTT_PORT);

        mqttClient.publish(
          mqttAvailabilityTopic,
          "online",
          true
        );

        mqttClient.subscribe(mqttCmdTopic, 1);

        mqttSnapshotValid = false;
        mqttForceStatePublish = true;
        backoffMs = 5000;
        wasConnected = true;

        mqttLogDiagnostics("conectado");
      }
      else
      {
        Serial.print("[MQTT] Falha ao conectar, estado=");
        Serial.print(mqttClient.state());
        Serial.print("; nova tentativa em ");
        Serial.print(backoffMs / 1000);
        Serial.println(" s");

        // Diagnostico 1.5.4: motivo real da falha TLS/rede,
        // heap no momento da tentativa e relogio (NTP).
        char tlsErr[128];
        int tlsCode = mqttTlsClient.lastError(
          tlsErr, sizeof(tlsErr)
        );
        Serial.print("[MQTT] erro TLS/rede codigo=");
        Serial.print(tlsCode);
        Serial.print(" msg=");
        Serial.println(tlsErr);
        Serial.print("[MQTT] heap livre=");
        Serial.print(ESP.getFreeHeap());
        Serial.print(" minimo=");
        Serial.print(ESP.getMinFreeHeap());
        Serial.print(" maior bloco=");
        Serial.print(ESP.getMaxAllocHeap());
        Serial.print(" relogio=");
        Serial.println((long)time(NULL));

        nextAttemptMs = millis() + backoffMs;
        backoffMs =
          backoffMs * 2 > 60000 ? 60000 : backoffMs * 2;
      }

      vTaskDelay(pdMS_TO_TICKS(250));
      continue;
    }

    mqttClient.loop();
    mqttMaybePublishState();

    if(millis() - lastDiagMs >= 60000)
    {
      lastDiagMs = millis();
      mqttLogDiagnostics("periodico");
    }

    vTaskDelay(pdMS_TO_TICKS(10));
  }
}

static void startMqttTask()
{
  // A fila existe mesmo com MQTT desativado: o loop() drena
  // sem precisar saber se o controle remoto esta ligado.
  mqttCommandQueue =
    xQueueCreate(8, sizeof(MqttCommand));

  if(mqttCommandQueue == NULL)
  {
    Serial.println("[MQTT] ERRO criando fila de comandos");
    return;
  }

  if(!mqttConfigured())
  {
    Serial.println(
      "[MQTT] Desativado: preencha MQTT_HOST no secrets.h"
    );
    return;
  }

  const char* prefix =
    MQTT_TOPIC_PREFIX[0] != 0
    ? MQTT_TOPIC_PREFIX
    : "esp32-radio";

  snprintf(
    mqttCmdTopic,
    sizeof(mqttCmdTopic),
    "%s/cmd",
    prefix
  );

  snprintf(
    mqttStateTopic,
    sizeof(mqttStateTopic),
    "%s/state",
    prefix
  );

  snprintf(
    mqttAvailabilityTopic,
    sizeof(mqttAvailabilityTopic),
    "%s/availability",
    prefix
  );

  // TLS validado com a CA embutida. Nada de setInsecure aqui.
  mqttTlsClient.setCACert(MQTT_ROOT_CA);

  // 1.5.4: a ES3C28P tem 8 MB de PSRAM OPI. Com
  // Ferramentas > PSRAM > OPI PSRAM no Arduino IDE, as
  // alocacoes grandes do TLS vao para a PSRAM e a segunda
  // conexao criptografada (stream + MQTT) cabe. Sem PSRAM,
  // o handshake morria com -32512 (sem memoria).
  Serial.print("[MQTT] PSRAM total=");
  Serial.print(ESP.getPsramSize());
  Serial.print(" livre=");
  Serial.println(ESP.getFreePsram());


  mqttClient.setServer(MQTT_HOST, MQTT_PORT);
  mqttClient.setCallback(mqttCallback);
  mqttClient.setBufferSize(1024);
  mqttClient.setKeepAlive(30);
  mqttClient.setSocketTimeout(15);
  mqttTlsClient.setHandshakeTimeout(30);

  BaseType_t created = xTaskCreatePinnedToCore(
    mqttTask,
    "MQTT Control",
    16384,
    NULL,
    1,
    NULL,
    0
  );

  if(created != pdPASS)
  {
    Serial.println("[MQTT] ERRO criando mqttTask");
  }
}

// ============================================================
// WEB SERVER
// ============================================================

void startWebServer()
{
  server.on(
    "/",
    handleRoot
  );


  server.on(
    "/stations",
    handleStations
  );


  server.on(
    "/station",
    handleStation
  );


  server.on(
    "/navigate",
    handleNavigate
  );


  server.on(
    "/favorite",
    handleFavorite
  );


  server.on(
    "/favoritesMode",
    handleFavoritesMode
  );


  server.on(
    "/playback",
    handlePlayback
  );


  server.on(
    "/mute",
    handleMute
  );


  server.on(
    "/volume",
    handleVolume
  );


  server.on(
    "/rgbIntensity",
    handleRgbIntensity
  );


  server.on(
    "/rgbMode",
    handleRgbMode
  );


  server.on(
    "/status",
    handleStatus
  );


  server.begin();
}


// ============================================================
// HEALTH MONITOR
// ============================================================

void healthMonitor()
{
  static uint32_t lastCheck = 0;


  if(
    millis() -
    lastCheck <
    5000
  )
  {
    return;
  }


  lastCheck =
    millis();


  if(
    radioConnected
    &&
    millis() -
    lastNetworkDataMs >
    15000
  )
  {
    strcpy(
      lastError,
      "Rede sem dados"
    );


    stationChangeRequested =
      true;
  }


  if(
    radioConnected
    &&
    lastDecoderDataMs != 0
    &&
    millis() -
    lastDecoderDataMs >
    15000
  )
  {
    strcpy(
      lastError,
      "Decoder parado"
    );


    stationChangeRequested =
      true;
  }
}


// ============================================================
// STATUS SERIAL
// ============================================================

void printStatus()
{
  static uint32_t last = 0;


  if(
    millis() -
    last <
    5000
  )
  {
    return;
  }


  last =
    millis();


  Serial.println();

  Serial.println(
    "========== RADIO =========="
  );


  Serial.print(
    "Radio       : "
  );


  Serial.println(
    stations[
      requestedStation
    ].name
  );


  Serial.printf(
    "Volume      : %d %%\n",
    volumePercent
  );


  Serial.printf(
    "Mute        : %s\n",
    muted
    ?
    "SIM"
    :
    "NAO"
  );


  Serial.printf(
    "Audio       : %d %%\n",
    (
      audioLevel *
      100
    )
    /
    255
  );


  Serial.printf(
    "Graves      : %d %%\n",
    (
      bassLevel *
      100
    )
    /
    255
  );


  Serial.printf(
    "Buffer      : %d %%\n",
    (
      xStreamBufferBytesAvailable(
        audioStreamBuffer
      )
      *
      100
    )
    /
    AUDIO_BUFFER_SIZE
  );


  Serial.printf(
    "RGB         : modo %d / %d %%\n",
    rgbMode,
    rgbIntensityPercent
  );


  Serial.printf(
    "Favoritos   : %d / %d\n",
    favoriteCount(),
    MAX_FAVORITES
  );


  Serial.printf(
    "Reconexoes  : %lu\n",
    reconnectCount
  );


  Serial.print(
    "Erro        : "
  );


  Serial.println(
    lastError
  );


  Serial.println(
    "==========================="
  );
}


// ============================================================
// SETUP
// ============================================================

void setup()
{
  Serial.begin(
    115200
  );


  delay(
    2500
  );


  preferences.begin(
    "internetRadio",
    false
  );


  requestedStation =
    preferences.getInt(
      "station",
      0
    );


  if(
    requestedStation < 0
    ||
    requestedStation >= stationCount
  )
  {
    requestedStation =
      0;
  }


  lastGoodStation =
    requestedStation;


  volumePercent =
    preferences.getUChar(
      "volume",
      20
    );


  muted =
    preferences.getBool(
      "muted",
      false
    );


  rgbMode =
    preferences.getUChar(
      "rgbMode",
      RGB_RHYTHM
    );


  if(rgbMode > RGB_RAINBOW)
  {
    rgbMode =
      RGB_RHYTHM;
  }


  rgbIntensityPercent =
    preferences.getUChar(
      "rgbInt",
      40
    );


  // ==========================================================
  // FAVORITOS 64 BITS + MIGRACAO AUTOMATICA
  // ==========================================================

  uint64_t savedFavorites64 =
    preferences.getULong64(
      "favorites64",
      0
    );


  if(savedFavorites64 == 0)
  {
    // Procura dados da versao anterior
    // que utilizava uint32_t.

    uint32_t oldFavorites =
      preferences.getUInt(
        "favorites",
        0
      );


    favoriteMask =
      (uint64_t)oldFavorites;


    if(oldFavorites != 0)
    {
      preferences.putULong64(
        "favorites64",
        favoriteMask
      );


      Serial.println(
        "[NVS] Favoritos migrados para 64 bits"
      );
    }


    // Apaga a chave antiga: sem isso, apagar todos os favoritos
    // (favorites64 = 0) faria a migracao rodar de novo no boot
    // seguinte e os favoritos antigos ressuscitariam.
    preferences.remove(
      "favorites"
    );
  }

  else
  {
    favoriteMask =
      savedFavorites64;


    preferences.remove(
      "favorites"
    );
  }


  favoritesOnly =
    preferences.getBool(
      "favOnly",
      false
    );


  rgbLedWrite(
    RADIO_RGB_PIN,
    0,
    0,
    0
  );


  audioStreamBuffer =
    xStreamBufferCreate(
      AUDIO_BUFFER_SIZE,
      AUDIO_TRIGGER_SIZE
    );


  if(
    audioStreamBuffer ==
    NULL
  )
  {
    Serial.println(
      "ERRO criando buffer"
    );


    while(true)
    {
      delay(1000);
    }
  }


  i2sInit();

  if (!codecInit()) {
    Serial.println("[AVISO] Verifique codec ES8311 e ligacoes da ES3C28P");
  }

  initDisplay();

  mp3.begin();


  WiFi.mode(
    WIFI_STA
  );


  WiFi.setSleep(
    false
  );


  WiFi.begin(
    WIFI_SSID,
    WIFI_PASSWORD
  );


  Serial.print(
    "Conectando WiFi"
  );


  uint32_t wifiStart =
    millis();


  while(
    WiFi.status() !=
    WL_CONNECTED
    &&
    millis() -
    wifiStart <
    15000
  )
  {
    Serial.print(".");

    delay(500);
  }


  Serial.println();


  if(WiFi.status() == WL_CONNECTED)
  {
    Serial.print(
      "IP: http://"
    );


    Serial.println(
      WiFi.localIP()
    );
  }
  else
  {
    // Sem travar o aparelho: display, touch, web e tarefas sobem
    // mesmo offline; a networkTask continua tentando reconectar.
    Serial.println(
      "[WIFI] Sem conexao inicial; continuando offline"
    );
  }


  startWebServer();


  xTaskCreatePinnedToCore(
    decodeTask,
    "MP3 Decoder",
    8192,
    NULL,
    3,
    NULL,
    1
  );


  xTaskCreatePinnedToCore(
    networkTask,
    "Internet Radio",
    12288,
    NULL,
    2,
    NULL,
    0
  );


  xTaskCreatePinnedToCore(
    rgbTask,
    "RGB Music",
    3072,
    NULL,
    1,
    NULL,
    1
  );


  startMqttTask();


  Serial.println(
    "[OK] Sistema iniciado"
  );
}


// ============================================================
// LOOP
// ============================================================

void loop()
{
  server.handleClient();

  processMqttCommands();

  updateDisplayTouch();

  saveSettingsIfNeeded();


  healthMonitor();


  printStatus();


  delay(2);
}