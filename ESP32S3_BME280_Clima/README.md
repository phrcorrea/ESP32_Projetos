# ESP32-S3 + BME280 + MQTT — v1.5.0

Estação de clima doméstica: uma ESP32-S3 lê temperatura, umidade e
pressão barométrica de um sensor BME280 e publica as leituras via
MQTT com TLS. Um painel web (Espaço **Painel do Clima ESP32** no
Muse) lê esse estado remotamente, mostra a leitura atual e guarda
o histórico — 1 medição por minuto por 30 dias e agregados por hora
por 3 anos.

A placa sempre conecta **para fora**: nenhuma porta precisa ser
aberta no roteador e nenhum dado fica exposto na rede local.

## Hardware

- Placa **ESP32-S3 N16R8** (16 MB de flash, 8 MB de PSRAM octal),
  com LED RGB endereçável na placa (`RGB_BUILTIN`).
- Módulo **BME280** (temperatura, umidade e pressão), interface I2C.
- Display **OLED SSD1306 de 0,96" 128x64** I2C (opcional): mostra
  temperatura, umidade, pressão e o estado Wi-Fi/MQTT na própria
  estação. A cada boot/reset (inclusive após um OTA) a telinha
  mostra `Painel Clima` e logo abaixo a versão (`v1.5.0`) por alguns segundos,
  para identificar a versão que subiu; depois volta à tela normal.
  Sem o display ligado, a estação funciona normalmente.
- Alimentação por USB ou fonte de 5 V; o sensor é alimentado em 3V3.
- **LDR** (sensor de luz) + resistor de **10 kΩ** para medir a
  iluminação ambiente em percentual calibrado (v1.5.0, ver
  "Ligação do LDR").

## Ligação (I2C)

Alimente o sensor em **3V3**, não em 5 V: o chip BME280 é de 3,3 V
e nem todo módulo tem conversão de nível adequada.

| BME280 | ESP32-S3 |
|---|---|
| VIN/VCC | 3V3 |
| GND | GND |
| SDA | GPIO8 |
| SCL | GPIO9 |
| CSB | 3V3 (seleciona I2C, se o pino existir) |
| SDO | GND = endereço 0x76; 3V3 = 0x77 (se existir) |

O firmware procura o sensor automaticamente em `0x76` e `0x77`.
GPIO8/GPIO9 são o I2C padrão (`Wire`) numa DevKit N16R8 típica e
ficam livres; evite GPIO35, GPIO36 e GPIO37, ocupados pela PSRAM
octal. Se a sua placa usar outros pinos livres, ajuste
`BME280_SDA_PIN` e `BME280_SCL_PIN` em
`ESP32S3_BME280_MQTT/config.h`.

### Display OLED (opcional)

O OLED SSD1306 divide o mesmo barramento I2C do BME280, em
paralelo — não precisa de pinos novos:

| OLED SSD1306 | ESP32-S3 |
|---|---|
| VCC | 3V3 |
| GND | GND |
| SDA | GPIO8 |
| SCL | GPIO9 |

Alimente em **3V3** para os níveis lógicos casarem com o sensor.
O firmware procura o display em `0x3C` e, se não responder, em
`0x3D`. A tela mostra, em fonte grande, temperatura (°C),
umidade (%UR) e pressão (hPa), com `W:OK/--` e `M:OK/--` no topo
para Wi-Fi e MQTT. O desenho roda em tarefa FreeRTOS própria,
atualiza só quando algo muda e passa pelo mutex do barramento
I2C, então nunca bloqueia Wi-Fi/MQTT nem colide com a leitura do
sensor. Se o display não estiver ligado, o firmware avisa no
Serial, tenta de novo a cada 10 s e a estação segue publicando
normalmente. Mantenha o BME280 afastado do display e da placa:
calor próximo vira leitura errada.

Mantenha o sensor afastado de fontes de calor (roteador, fonte,
caixa fechada sobre a placa): ele mede o ar ao redor dele, e calor
próximo vira leitura errada.

### Ligação do LDR (iluminação ambiente, v1.5.0)

Divisor de tensão com o nó no **GPIO4** (ADC1 — convive com o
Wi-Fi; ADC2, como o GPIO13, conflita com o rádio e não serve).
GPIO5, GPIO6 e GPIO7, também ADC1, são alternativas livres;
GPIO4 não é strapping, USB (19/20), I2C (8/9) nem PSRAM (35/36/37).

```text
3V3 ─── LDR ───┬─── GPIO4 (ADC)
               │
              10k
               │
GND ───────────┴─── GND
```

| Ligação | Vai para |
|---|---|
| Um terminal do LDR | 3V3 |
| Outro terminal do LDR | GPIO4 **e** um terminal do resistor de 10 kΩ |
| Outro terminal do resistor | GND |

Mais luz → resistência do LDR cai → tensão no GPIO4 sobe.
Com LDR típico (claro ~1–10 kΩ, escuro ~100 kΩ–1 MΩ) e resistor
de **10 kΩ**, o nó vai de ~3,0 V (luz forte) a ~0,03 V (escuro
total), espalhado pela escala do ADC. Com **1 kΩ** funciona, mas
comprime tudo embaixo (luz típica ~0,3 V, escuro ~0,03 V):
pouca resolução justamente na penumbra. Por isso 10 kΩ.

**Calibração de dois pontos** (guardada na NVS, namespace
`clima-ldr`; sobrevive a OTA e ao reset de credenciais):

1. Monte o divisor e deixe o LDR onde a estação vai ficar.
2. Apague toda a luz do ambiente, espere alguns segundos e
   publique `light=cal_dark` em `esp32-clima/cmd` (sem retained).
3. Acenda toda a luz do ambiente, espere alguns segundos e
   publique `light=cal_light`.
4. Confira no estado/painel: `light_calibrated: true` e
   `light_pct` perto de 100 com a luz acesa, perto de 0 apagada.

Sem os dois pontos (ou com span pequeno demais, que a placa
recusa para não apagar calibração boa), `light_pct` é só a
fração bruta da escala do ADC e sai com
`light_calibrated: false` — não é percentual de luz de verdade.
`light=cal_reset` apaga a calibração. O percentual é relativo
ao ambiente calibrado, não é lux: serve para saber se a luz do
local está acesa, apagada ou na penumbra, não para fotometria.

## Como compilar e gravar

1. No Arduino IDE, instale as bibliotecas **Adafruit BME280
   Library**, **Adafruit Unified Sensor**, **Adafruit SSD1306**,
   **Adafruit GFX Library** e **PubSubClient** (aceite as
   dependências que o IDE oferecer).
2. Abra `ESP32S3_BME280_MQTT/ESP32S3_BME280_MQTT.ino`.
3. **Primeira gravação da v1.4.0 (ou placa nova):** copie
   `secrets.example.h` para `secrets.h` na mesma pasta, preencha
   com a sua rede Wi-Fi e a credencial MQTT da placa e **apague a
   linha `#define SECRETS_ARE_DUMMY 1`**. Na primeira boot, o
   firmware migra as credenciais para a NVS da placa (ver
   "Segredos na NVS e OTA automático"). O `secrets.h` é só seu:
   nunca compartilhe nem versione (o `.gitignore` já o protege).
   Depois da migração, o `secrets.h` pode sair da pasta: o
   firmware compila sem ele (build genérico, sem segredo) e usa
   as credenciais da NVS. ⚠️ **Não instale a v1.4.0 genérica
   direto sobre a v1.3.2**: sem NVS provisionada e sem
   `secrets.h` real, a placa fica sem credenciais
   (`secrets_source: "none"`) até regravar via USB com o
   `secrets.h` real. A primeira v1.4.0 tem de ser compilada pelo
   dono, com o `secrets.h` dele (USB ou OTA privado); daí em
   diante, OTA genérico.
4. Selecione a placa **ESP32S3 Dev Module** (ou o equivalente
   exato da sua placa) e configure:
   - **Flash Size: 16MB**
   - **PSRAM: OPI PSRAM**
   - **USB CDC On Boot: Enabled**
   - **Partition Scheme: 16M Flash (3MB APP/9.9MB FATFS)**
     (slots OTA de 3 MB; é o esquema alinhado na placa).
     **Huge APP não serve** (não tem partição OTA). Trocar o
     esquema de partições exige gravar via USB.
5. Grave e abra o Monitor Serial em **115200**.

Saída esperada no Serial:

```text
ESP32-S3 + BME280 + MQTT/TLS v1.5.0
[SEGREDOS] credenciais da NVS (namespace clima)
[BME280] encontrado em I2C 0x76 (SDA=8 SCL=9)
[OLED] encontrado em I2C 0x3C
[BME280] 24.10 C | 58.0 %UR | 925.40 hPa | alt 763.0 m
[WiFi] conectado, IP 192.168.0.10, RSSI -40 dBm
[NTP] sincronizacao solicitada (nao bloqueante)
[MQTT] conectado
[MQTT] state publicado: {...}
```

A pressão absoluta depende da altitude do local: em São Paulo,
algo perto de 920–935 hPa é plausível (bem abaixo dos 1013 hPa do
nível do mar). A altitude publicada é só uma estimativa a partir
da pressão; temperatura, umidade e pressão são as medições reais.

## MQTT com TLS

Broker: **MQTTY** (https://mqtty.com), conexão MQTT sobre TLS na
porta **8883**, com a CA raiz embutida no firmware — sem
`setInsecure()`. A placa sincroniza o relógio por NTP antes de
conectar, porque a validação do certificado depende da hora certa.
Wi-Fi e NTP são tratados sem bloquear a tarefa MQTT: se a rede
cair, a placa continua tentando reconectar sozinha.

A placa usa uma credencial própria do projeto, limitada ao
prefixo `esp32-clima`, guardada na NVS da placa (migrada do
`secrets.h` local na primeira boot da v1.4.0).
Tópicos:

| Tópico | Direção | Conteúdo |
|---|---|---|
| `esp32-clima/state` | placa → broker, **retido** | JSON com a leitura e a saúde da placa |
| `esp32-clima/availability` | placa → broker, **retido** | `online` / `offline` (Last Will `offline`) |
| `esp32-clima/cmd` | broker → placa, nunca retido | `status`, `interval=5..3600`, `display=on`, `display=off`, `light=cal_dark`, `light=cal_light`, `light=cal_reset` ou `ota=<url-https>\|<sha256-hex-64>` |

A placa publica a cada **10 segundos** (ajustável pelo comando
`interval=...`; ao reiniciar, volta para 10 s). Comandos são
validados e executados pela tarefa MQTT; qualquer outro texto é
ignorado.

Exemplo do JSON publicado em `esp32-clima/state`:

```json
{
  "sensor": "BME280", "sensor_ok": true, "i2c_address": "0x76",
  "temperature_c": 24.10, "humidity_pct": 58.0, "pressure_hpa": 925.40,
  "altitude_m": 763.0, "interval_s": 10, "sequence": 42,
  "epoch": 1798637208, "rssi_dbm": -40, "uptime_s": 420,
  "heap_free": 201000, "chip_temp_c": 36.9, "reset_reason": "poweron",
  "mqtt_reconnects": 0, "wifi_reconnects": 0, "sensor_errors": 0,
  "wifi_channel": 1, "ip": "192.168.0.10",
  "firmware": "1.5.0", "time_valid": true, "health": "healthy",
  "reading_age_s": 2, "display_on": true,
  "secrets_source": "nvs",
  "light_raw": 2047, "light_pct": 62.5, "light_calibrated": true,
  "ota": "idle"
}
```

Se o sensor falhar, o JSON sai com `"sensor_ok": false` e
`"health": "degraded"`, sem valores inventados. O campo
`"display_on"` indica se o OLED está ligado pelo comando
`display=on`/`display=off` (idempotente: repetir o mesmo comando
não muda nada; ao reiniciar, o display volta ligado).
O campo `"ota"` indica o estado da atualização remota
(`idle`, `downloading` com `ota_progress`, ou `error` com
`ota_error`; após uma tentativa, `ota_heap_min` traz o menor
heap livre observado no download). O campo `"health"` é
honesto: `healthy` só com leitura recente; durante um OTA sai
`ota`, com leitura de mais de 60 s sai `stale`, sem relógio
sincronizado sai `time_unsynced` e com sensor falhando sai
`degraded`. O campo `"reading_age_s"` diz a idade real da
medição publicada, para o painel não gravar dado congelado
como se fosse atual. O campo `"secrets_source"` diz de onde
vieram as credenciais nesta boot — `nvs` (normal, depois da
migração), `secrets_h` (boot que migrou, ou NVS indisponível)
ou `none` (sem credenciais) — sem expor valor nenhum.
Os campos `light_raw` (ADC 0–4095, média de 16 amostras),
`light_pct` (0–100) e `light_calibrated` trazem a iluminação
ambiente do LDR; sem calibração válida, `light_pct` é fração
bruta da escala e `light_calibrated` sai `false` (ver "Ligação
do LDR"). No OLED, o percentual aparece discreto no topo
(`L:62%`, entre `CLIMA` e `W/M`), sem mudar as três linhas
grandes aprovadas.
A exibição (OLED e painel) usa **uma casa decimal** em temperatura, umidade e pressão, compatível com a precisão real do BME280 (±0,5 °C, ±3 %UR, ±1,0 hPa). O JSON publicado mantém a resolução completa para não degradar médias e histórico.


## LED de diagnóstico

O LED RGB da placa mostra o estado da conexão num relance, com
intensidade baixa (~10%), controlado por tarefa FreeRTOS própria
para nunca bloquear Wi-Fi/MQTT:

| LED | Significado |
|---|---|
| 🔴 vermelho piscando | sem Wi-Fi (ao ligar ou se a conexão cair) |
| 🟢 verde, duas piscadas | acabou de conectar no Wi-Fi |
| 🔵 flash azul curto | leitura publicada com sucesso no MQTT (a cada 10 s) |
| 🟣 roxo piscando | atualizando o firmware via OTA |

## Painel

O **Painel do Clima ESP32** (Espaço no Muse) lê
`esp32-clima/state` e `esp32-clima/availability` com a
credencial guardada só no servidor do painel, nunca exibida e
nunca embutida em código. Mostra a leitura atual, a tendência da
pressão, o gráfico do histórico (janelas de 1 h, 12 h, 24 h e
7 dias, resoluções de 1, 5, 15 min e 1 h, arrastável no tempo),
a mínima/média/máxima do dia apontado, exportação CSV e uma
seção recolhível com a saúde da placa. Buraco no histórico
significa placa offline naquele trecho — o painel não interpola
valores.

O painel **não é só leitura**: pelo botão no próprio painel e
por voz com a Amora ele comanda o display
(`display=on`/`display=off`), a calibração do LDR (cartão
**Iluminação** com percentual, histórico, gráfico 0–100%, CSV
e botões "Calibrar escuro"/"Calibrar claro") e a atualização
OTA (`updateFirmware` com URL + SHA-256 + versão esperada) —
tudo publicado pelo servidor do painel em `esp32-clima/cmd`,
sem retained, só para o dono/agente, com confirmação pelo
estado republicado pela placa. O código do painel está em
`app-painel/`.

## Atualização OTA

O firmware pode ser atualizado sem cabo.
**A primeira gravação com OTA é via USB**, já com um esquema
de partições com slots OTA (ver "Como compilar e gravar");
depois disso, as próximas versões vão pelo ar.

Para gerar uma versão nova:

1. No Arduino IDE, **Sketch → Export Compiled Binary**. Use o
   arquivo `ESP32S3_BME280_MQTT.ino.bin` gerado (não o
   `.merged.bin`, que é para gravação completa via USB).
2. Calcule o SHA-256 do `.bin`:
   - Windows (PowerShell): `Get-FileHash arquivo.bin -Algorithm SHA256`
   - Linux: `sha256sum arquivo.bin`
   - macOS: `shasum -a 256 arquivo.bin`
3. Hospede o `.bin` num endereço HTTPS (por exemplo, um release
   do GitHub; a placa segue os redirects). Desde a v1.4.0, o
   `.bin` **genérico** (compilado sem `secrets.h`, ou com o
   dummy marcado) **não carrega segredo nenhum** e pode ficar em
   lugar público; as credenciais da placa estão na NVS e um
   binário genérico nunca as apaga nem sobrescreve. Só um build
   de provisionamento, compilado com `secrets.h` real, carrega
   os segredos — esse nunca vai para lugar público.
4. Publique no tópico `esp32-clima/cmd`, **sem retained**:

   ```text
   ota=https://exemplo.com/ESP32S3_BME280_MQTT.ino.bin|<sha256-hex-64>
   ```

A placa baixa o arquivo, grava na partição OTA inativa e
calcula o SHA-256 durante o download. **Só finaliza e reinicia
se o hash conferir** com o do comando; se não conferir, descarta
tudo e segue na versão atual. A integridade vem do hash recebido
pelo canal MQTT/TLS autenticado — é por isso que o download pode
usar `setInsecure()` sem abrir mão da verificação. Sem hash
válido, não há atualização.

Durante o OTA, o LED pisca roxo, o OLED mostra
`ATUALIZANDO FIRMWARE` com a porcentagem e o JSON de estado traz
`"ota": "downloading"` com `ota_progress` e `"health": "ota"`.
Download sem `Content-Length` (chunked, desde a v1.4.1) também
é aceito: o limite passa a ser o tamanho da partição OTA, com
o mesmo prazo e hash, e o progresso sai em KB baixados
(`ota_downloaded_kb` no JSON, `N KB` no OLED), sem % inventado.
Se algo falhar, o estado vira `"ota": "error"` com o motivo em
`ota_error`, e a estação continua funcionando na versão
anterior.

Freios do OTA (inalterados na v1.4.0):

- **Prazo total de 5 minutos** do início ao fim do download;
  estourou, aborta e nada muda.
- **Cooldown de 10 minutos** entre tentativas, falha ou
  sucesso (o sucesso sobrevive ao restart via memória RTC).
- **URL de rede local recusada**: `localhost`, `*.local`,
  literal IPv6 e IP literal em faixa privada, loopback,
  link-local, CGNAT ou reservada não são aceitos. Isso não
  cobre um nome público que resolva para IP privado (DNS
  rebinding).
- **Segundo comando OTA** durante um download é rejeitado com
  log e `ota_error`, sem sobrescrever URL/hash em uso; fila de
  comandos cheia também é logada e publicada como rejeição.
- **Heap mínimo de 80 KB** checado antes de gravar; abaixo
  disso, aborta limpo. O menor heap do download sai no Serial
  e em `ota_heap_min` no estado.

Rollback: o firmware novo só é marcado como válido após
**5 minutos contínuos** de operação saudável (MQTT conectado,
leitura válida e recente, publicação ok). Atenção: o rollback
automático só existe se o bootloader tiver sido compilado com
`CONFIG_BOOTLOADER_APP_ROLLBACK_ENABLE`; no build padrão do
Arduino-ESP32 isso **não é garantido** pelo esquema de
partições. Para conferir, verifique a configuração do SDK do
pacote de placas instalado (arquivo `sdkconfig` do build) ou
teste na prática com um firmware que falhe de propósito —
sem essa prova, trate o rollback como não existente e o cabo
USB como o caminho de recuperação.

Risco residual, declarado sem maquiagem: desde a v1.4.0 o
`.bin` genérico não carrega segredo, então interceptar o
download (`setInsecure()`) não vaza credencial; mas quem tiver
a credencial MQTT do projeto continua podendo comandar um OTA
com o binário que quiser — o hash prova integridade, não
autoria. Assinar o firmware com chave verificada na placa é a
mitigação que falta. E um build de provisionamento com
`secrets.h` real continua carregando os segredos compilados:
hospede esse só em lugar de confiança (ou grave via USB) e
proteja a credencial MQTT como uma senha da casa.

## Segredos na NVS e OTA automático (v1.4.0)

Até a v1.3.2, Wi-Fi e credencial MQTT iam compilados dentro do
`.bin`: todo OTA precisava de um binário com segredo, compilado
pelo dono e hospedado em lugar privado. A v1.4.0 tira os
segredos do binário:

- **Migração:** na boot, o firmware lê as credenciais (SSID e
  senha do Wi-Fi; host, porta, usuário e senha do MQTT; prefixo
  dos tópicos) da **NVS** (namespace `clima`). Se a NVS estiver
  vazia e o build tiver `secrets.h` **real**, ele grava os
  valores na NVS (marcador de provisionado por último, para uma
  queda de energia no meio não deixar meio segredo valendo) e
  usa esses valores; o estado publica
  `"secrets_source": "secrets_h"` nessa boot e `"nvs"` nas
  seguintes.
- **NVS vence sempre:** com a NVS provisionada, o `secrets.h`
  compilado é ignorado. Placeholder/dummy **nunca** grava na
  NVS: build sem `secrets.h`, com `#define SECRETS_ARE_DUMMY 1`
  ou com valores começando com `TROQUE` (inclui os valores do
  `secrets.example.h` antigo) é tratado como genérico e não
  apaga nem sobrescreve segredo bom.
- **OTA automático:** depois da migração, qualquer `.bin`
  genérico compilado sem segredos (pela Amora, por exemplo)
  pode ser comandado pelo `ota=<url>|<sha256>` de sempre, com
  os mesmos freios (prazo de 5 min, cooldown de 10 min,
  anti-SSRF, hash conferido). A placa mantém Wi-Fi e MQTT da
  NVS entre versões.
- **Primeira instalação:** a primeira v1.4.0 precisa ser um
  build com o `secrets.h` real do dono (USB, ou OTA de binário
  privado compilado por ele), porque é ela que provisiona a
  NVS. Instalar direto o binário genérico sobre a v1.3.2 deixa
  a placa sem credenciais — ela segue medindo e mostrando no
  OLED, LED vermelho, Serial avisando
  `secrets_source=none`, mas fora do Wi-Fi/MQTT até regravar
  via USB com o `secrets.h` real. Não é brick: o cabo resolve.
- **Trocar Wi-Fi/credencial (reset):** segure o botão **BOOT**
  por **10 segundos** com a placa ligada: o firmware limpa só
  o namespace `clima` da NVS e reinicia (o Serial conta os
  segundos; soltar cancela). Depois grave via USB um build com
  o `secrets.h` novo, que migra na boot. Alternativa: Arduino
  IDE com *Erase All Flash Before Sketch Upload* ligado numa
  gravação via USB com o `secrets.h` novo (desligar depois).
  Não existe comando MQTT de reset de propósito: quem tem a
  credencial MQTT mandaria também o passo de confirmação, então
  confirmação em dois passos pelo mesmo canal não autentica
  nada — só criaria um jeito remoto de deixar a estação fora
  do ar até alguém ir com o cabo. E no caso principal (trocou
  o Wi-Fi), a placa nem estaria online para receber o comando.
  Acesso físico ao BOOT é a autorização.
- **O que não muda:** publicação a cada 10 s, tópicos
  `esp32-clima/*`, LED, `display=on/off`, health honesto, tela
  original sem altitude, uma casa decimal e todos os freios do
  OTA. O Serial loga a fonte das credenciais, nunca os valores.

## Segurança

- Senhas só na NVS da placa, no `secrets.h` local de
  provisionamento e no servidor do painel; nada de senha em
  código, ZIP, conversa ou repositório. O `.bin` genérico de
  OTA não carrega segredo; build com `secrets.h` real, só via
  USB ou hospedagem privada.
- MQTT sempre com TLS e validação de certificado pela CA raiz
  embutida; sem broker público e sem porta aberta no roteador.
- Credencial da placa limitada ao prefixo `esp32-clima`: ela não
  alcança outros projetos.
- Comandos aceitos são apenas `status`, `interval=5..3600`,
  `display=on`/`display=off`, `light=cal_dark`/`light=cal_light`/`light=cal_reset` e `ota=<url-https>|<sha256>`,
  validados na placa e nunca retidos.
- Risco residual conhecido do OTA: comando OTA ao alcance de
  quem tiver a credencial MQTT, sem assinatura de firmware
  (ver "Atualização OTA"). Reset de credenciais só com acesso
  físico (BOOT por 10 s), sem comando remoto.

## Estrutura do projeto

```text
ESP32S3_BME280_MQTT/
  ESP32S3_BME280_MQTT.ino   firmware (v1.5.0)
  config.h                  pinos I2C e do LDR (GPIO4), endereço do OLED, intervalo padrão, altitude
  secrets.example.h         modelo dummy — copie para secrets.h, preencha e apague o SECRETS_ARE_DUMMY
  .gitignore                protege o secrets.h
app-painel/                 código-fonte do Painel do Clima (Espaço no Muse)
README.md                   este arquivo
PARA-O-MUSE.md              guia para outro Muse reproduzir e operar o sistema
```

## Conferência rápida

1. Serial mostra o BME280 em `0x76`/`0x77`, o OLED em
   `0x3C`/`0x3D` (se ligado) e leituras plausíveis; a tela
   mostra temperatura, umidade, pressão e `W:OK M:OK`.
2. LED: vermelho → verde duas vezes → flash azul a cada 10 s.
3. Serial mostra Wi-Fi, NTP e `[MQTT] conectado`.
4. O estado retido aparece no MQTTY e no Painel do Clima, com
   `"firmware": "1.5.0"` e `"secrets_source": "nvs"` (na boot da
   migração, `"secrets_h"`; na seguinte, `"nvs"`).
5. Desligar o Wi-Fi faz o LED voltar ao vermelho; religar repete
   o verde duas vezes e o azul.
