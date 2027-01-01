# ESP32-S3 + BME280 + MQTT — v1.3.1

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
  estação. Sem o display ligado, a estação funciona normalmente.
- Alimentação por USB ou fonte de 5 V; o sensor é alimentado em 3V3.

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

## Como compilar e gravar

1. No Arduino IDE, instale as bibliotecas **Adafruit BME280
   Library**, **Adafruit Unified Sensor**, **Adafruit SSD1306**,
   **Adafruit GFX Library** e **PubSubClient** (aceite as
   dependências que o IDE oferecer).
2. Abra `ESP32S3_BME280_MQTT/ESP32S3_BME280_MQTT.ino`.
3. Copie `secrets.example.h` para `secrets.h` na mesma pasta e
   preencha com a sua rede Wi-Fi e a credencial MQTT da placa.
   O `secrets.h` é só seu: nunca compartilhe nem versione
   (o `.gitignore` já o protege).
4. Selecione a placa **ESP32S3 Dev Module** (ou o equivalente
   exato da sua placa) e configure:
   - **Flash Size: 16MB**
   - **PSRAM: OPI PSRAM**
   - **USB CDC On Boot: Enabled**
   - **Partition Scheme:** um esquema **com slots OTA**, por
     exemplo **Default 4MB with spiffs** ou um esquema de 16MB
     com OTA. **Huge APP não serve** (não tem partição OTA).
     Se o binário não couber no slot do Default, use
     **Minimal SPIFFS (1.9MB APP with OTA)**. Trocar o esquema
     de partições exige gravar via USB.
5. Grave e abra o Monitor Serial em **115200**.

Saída esperada no Serial:

```text
ESP32-S3 + BME280 + MQTT/TLS v1.3.1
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
prefixo `esp32-clima`, guardada somente no `secrets.h` local.
Tópicos:

| Tópico | Direção | Conteúdo |
|---|---|---|
| `esp32-clima/state` | placa → broker, **retido** | JSON com a leitura e a saúde da placa |
| `esp32-clima/availability` | placa → broker, **retido** | `online` / `offline` (Last Will `offline`) |
| `esp32-clima/cmd` | broker → placa, nunca retido | `status`, `interval=5..3600`, `display=on`, `display=off` ou `ota=<url-https>\|<sha256-hex-64>` |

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
  "firmware": "1.3.1", "time_valid": true, "health": "healthy",
  "reading_age_s": 2, "display_on": true, "ota": "idle"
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
como se fosse atual.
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

O painel **não é só leitura**: ele comanda o display da estação
pelo botão no próprio painel e por voz com a Amora
(`display=on`/`display=off` publicados pelo servidor do painel
em `esp32-clima/cmd`, sem retained, com confirmação pelo estado
republicado pela placa). Os demais comandos (`status`,
`interval=...`, `ota=...`) são publicados no tópico
`esp32-clima/cmd`, sem retained, pelo painel do MQTTY ou por
quem tiver a credencial do projeto.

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
   do GitHub; a placa segue os redirects). **Atenção:** o `.bin`
   carrega as credenciais do `secrets.h` compiladas dentro dele —
   não publique o binário em lugar público.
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
Se algo falhar, o estado vira `"ota": "error"` com o motivo em
`ota_error`, e a estação continua funcionando na versão
anterior.

Freios do OTA (v1.3.1):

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

Risco residual, declarado sem maquiagem: o `.bin` ainda
carrega os segredos compilados (Wi-Fi e credencial MQTT) e o
download usa `setInsecure()`, então quem interceptar o
download lê o binário; e quem tiver a credencial MQTT do
projeto pode comandar um OTA com o binário que quiser — o
hash prova integridade, não autoria. A mitigação de fundo é
tirar os segredos do binário (provisionar na NVS uma vez, via
USB) e assinar o firmware com chave verificada na placa.
Isso ficou fora desta versão por decisão do dono do projeto;
até lá, hospede o `.bin` só em lugar de confiança e proteja a
credencial MQTT como uma senha da casa.

## Segurança

- Senhas só no `secrets.h` local da placa e no servidor do
  painel; nada de senha em código, ZIP, conversa ou repositório.
- MQTT sempre com TLS e validação de certificado pela CA raiz
  embutida; sem broker público e sem porta aberta no roteador.
- Credencial da placa limitada ao prefixo `esp32-clima`: ela não
  alcança outros projetos.
- Comandos aceitos são apenas `status`, `interval=5..3600`,
  `display=on`/`display=off` e `ota=<url-https>|<sha256>`,
  validados na placa e nunca retidos.
- Risco residual conhecido do OTA: binário com segredos
  compilados e comando OTA ao alcance de quem tiver a
  credencial MQTT (ver "Atualização OTA").

## Estrutura do projeto

```text
ESP32S3_BME280_MQTT/
  ESP32S3_BME280_MQTT.ino   firmware (v1.3.1)
  config.h                  pinos I2C, endereço do OLED, intervalo padrão, altitude
  secrets.example.h         modelo — copie para secrets.h e preencha
  .gitignore                protege o secrets.h
README.md                   este arquivo
```

## Conferência rápida

1. Serial mostra o BME280 em `0x76`/`0x77`, o OLED em
   `0x3C`/`0x3D` (se ligado) e leituras plausíveis; a tela
   mostra temperatura, umidade, pressão e `W:OK M:OK`.
2. LED: vermelho → verde duas vezes → flash azul a cada 10 s.
3. Serial mostra Wi-Fi, NTP e `[MQTT] conectado`.
4. O estado retido aparece no MQTTY e no Painel do Clima, com
   `"firmware": "1.3.1"`.
5. Desligar o Wi-Fi faz o LED voltar ao vermelho; religar repete
   o verde duas vezes e o azul.
