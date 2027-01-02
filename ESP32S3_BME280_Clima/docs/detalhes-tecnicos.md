# Detalhes técnicos — estação de clima ESP32-S3 (v1.8.4)

Detalhes internos para quem vai desenvolver, operar ou contribuir.
Para montar e usar, comece pelo [`../README.md`](../README.md).

## Ligação do LDR e calibração (iluminação ambiente, v1.5.0)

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

## Modo noturno automático (v1.6.0)

Com o LDR calibrado, a estação apaga o próprio brilho no escuro:
comando `night=auto|on|off` em `esp32-clima/cmd` (sem retained),
persistido na NVS (namespace `clima-night`; sobrevive a reboot,
OTA e ao reset de credenciais), **padrão `auto`**.

- **`auto`**: entra no noturno quando `light_pct` calibrado fica
  abaixo de **5% por 30 s seguidos** e sai quando passa de
  **10% por 10 s seguidos** (histerese: na penumbra entre 5% e
  10% mantém o estado, sem piscar na fronteira). Sem calibração
  válida, o `auto` nunca entra sozinho.
- **`on`**: noturno forçado, na hora. **`off`**: nunca entra.
  Voltar para `auto` mantém o estado atual até a condição
  sustentada de entrada/saída acontecer.
- No noturno: o **OLED vai ao brilho mínimo** (`dim`, legível de
  perto, sem apagar de vez) e o **flash azul** de publicação do
  LED apaga. O vermelho de sem Wi-Fi, o verde de conexão e o
  roxo de OTA continuam — são alerta/diagnóstico — e a tela de
  progresso do OTA volta ao brilho normal durante a atualização.
- `display=off` manual continua mandando: desligado pelo dono
  vence o noturno; `display=on` volta ao comportamento do modo.
- O estado publica `"night_mode"` (`auto|on|off`) e
  `"night_active"` (true/false); transições e o comando `night=`
  forçam publicação imediata. No painel, os botões ficam no
  cartão **Modo noturno** (Automático/Ligado/Desligado),
  mostrando o estado real vindo da placa. Não há cartão nem
  botões de display no painel: ligar/desligar a telinha é só
  por voz/ação (`setDisplay`).

## Versões provadas da build v1.8.4

Build de referência (a que gerou o `.bin` v1.8.4 provado na
placa): `arduino-cli` **1.6.1**, core **esp32:esp32 3.3.13**
(não 4.x) e bibliotecas **Adafruit BME280 Library 2.3.0**,
**Adafruit Unified Sensor 1.2.0**, **Adafruit SSD1306 2.5.18**,
**Adafruit GFX Library 2.0.1**, **Adafruit BusIO 1.17.4**
(dependência) e **PubSubClient 2.8**. FQBN:
`esp32:esp32:esp32s3:USBMode=hwcdc,CDCOnBoot=cdc,FlashSize=16M,PSRAM=opi,PartitionScheme=app3M_fat9M_16MB`.
O `build.sh` da raiz compila com `arduino-cli`, imprime as
versões instaladas de core e bibliotecas e avisa em caixa alta
quando compila com `secrets.h` real (binário com credenciais,
nunca hospedar publicamente). Sem `secrets.h`, ele injeta um
dummy só na cópia de build: binário genérico, sem segredo.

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
| `esp32-clima/cmd` | broker → placa, nunca retido | `status`, `interval=5..3600`, `display=on`, `display=off`, `light=cal_dark`, `light=cal_light`, `light=cal_reset`, `night=auto`, `night=on`, `night=off` ou `ota=<url-https>\|<sha256-hex-64>` |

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
  "firmware": "1.8.4", "time_valid": true, "health": "healthy",
  "reading_age_s": 2, "display_on": true,
  "night_mode": "auto", "night_active": false,
  "secrets_source": "nvs",
  "light_raw": 2047, "light_pct": 62.5, "light_calibrated": true,
  "wifi_attempts": 1, "mqtt_attempts": 1, "publish_failures": 0,
  "wdt_armed": true, "wdt_restarts": 0, "wdt_last_cause": "none",
  "wdt_last_age_s": 0, "wdt_degraded": false,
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
grandes aprovadas. Os campos `night_mode` e `night_active`
trazem o modo noturno (ver "Modo noturno automático").
A exibição (OLED e painel) usa **uma casa decimal** em temperatura, umidade e pressão, compatível com a precisão real do BME280 (±0,5 °C, ±3 %UR, ±1,0 hPa). O JSON publicado mantém a resolução completa para não degradar médias e histórico.

## Watchdog e reconexões (v1.7.0)

Uma tarefa supervisora (`wdtTask`) monitora o heartbeat de
progresso de `loopTask`, `mqttTask` e `displayTask`, com prazo
por fase (loop/MQTT/display 30 s; MQTT conectando 120 s; OTA
60 s sem progresso, com teto absoluto de 360 s) e se inscreve
no TWDT do core como rede de segurança. O princípio é monitorar
progresso de ciclo, nunca sucesso de rede: ficar sem Wi-Fi, sem
NTP ou sem broker por horas não reinicia a placa. Se uma tarefa
travar além do prazo, a causa e a idade vão para a RTC e para o
JSON (`wdt_armed`, `wdt_restarts` desde o último power-on,
`wdt_last_cause`, `wdt_last_age_s`, `wdt_degraded`); após 4
restarts consecutivos do supervisor, os prazos não-OTA
multiplicam por 4 até 15 min estáveis.

Reconexões usam espera progressiva com jitter de ±20%, sem
delay longo e sem desgaste de NVS: Wi-Fi 15→30 s, MQTT
5→10→20→40→60 s (autenticação recusada salta direto ao teto) e
publish falho 2→4→8→10 s. A escada só zera após 60 s de
conexão estável, então flap de rede não vira martelada;
pré-requisito ausente (sem Wi-Fi ou sem relógio) não conta como
falha. Sucesso MQTT exige connect + subscribe do comando +
publish do `online`, nessa ordem e checando os retornos.
Contadores honestos no estado: `wifi_attempts`, `mqtt_attempts`,
`publish_failures`, além de `wifi_reconnects`/`mqtt_reconnects`
só após sucesso completo. Limitação conhecida:
`setSocketTimeout(4)` pode barrar um broker legítimo com
CONNACK acima de 4 s após o TLS (trade-off contra o TWDT de
5 s) — se o MQTT não conectar com Wi-Fi bom, é o primeiro
suspeito (log `estado=-4`).

## LED de diagnóstico

O LED RGB da placa mostra o estado da conexão num relance, com
intensidade baixa (~10%), controlado por tarefa FreeRTOS própria
para nunca bloquear Wi-Fi/MQTT:

| LED | Significado |
|---|---|
| 🔴 vermelho piscando | sem Wi-Fi (ao ligar ou se a conexão cair) |
| 🟢 verde, duas piscadas | acabou de conectar no Wi-Fi |
| 🔵 flash azul curto | leitura publicada com sucesso no MQTT (a cada 10 s); **apagado no modo noturno** |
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

O painel **não é só leitura**: pelos botões no próprio painel
ele comanda o modo noturno
(`night=auto`/`night=on`/`night=off`, botões
Automático/Ligado/Desligado no cartão **Modo noturno**) e a
calibração do LDR (cartão
**Iluminação** com percentual, histórico, gráfico 0–100%, CSV
e botões "Calibrar escuro"/"Calibrar claro") e a atualização
OTA (`updateFirmware` com URL + SHA-256 + versão esperada).
O display (`display=on`/`display=off`) não tem botões no
painel: só por voz com a Amora, pela ação `setDisplay` —
tudo publicado pelo servidor do painel em `esp32-clima/cmd`,
sem retained, só para o dono/agente, com confirmação pelo
estado republicado pela placa. O código do painel está em
`app-painel/`.

Backup do histórico: a ação `exportHistoryPage` (só dono/agente,
somente leitura) exporta as duas camadas completas de forma
paginada e com snapshot consistente (`meta` com contagens e
tetos, depois minuto e horário até o cursor acabar), campos crus
como gravados e lista branca estrita — nunca credencial, token
ou configuração. Uma rotina semanal do Muse grava o backup fora
do banco do painel como NDJSON + manifesto com SHA-256 e
contagens conferidas. Os pontos brutos de calibração do LDR
(`cal_dark`/`cal_light`) vivem só na NVS da placa e não são
publicados no estado, portanto não entram no backup; o
manifesto registra essa limitação e se a calibração está ativa.

**Não compartilhe este Espaço.** O histórico (`getHistory`,
`exportHistoryPage`), os diagnósticos da placa e o disparo de
leitura ao vivo são só do dono e do agente dele; quem não é dono
recebe no status apenas a leitura atual e o frescor dela
(`measured_at`/`reading_age_s`/`stale` — leitura velha com placa
online aparece com selo âmbar "Online · leitura velha" e aviso
visível, sem esconder os valores), sem histórico, diagnósticos,
usuário da credencial ou mensagem do leitor. Residual aceito: a
leitura atual continua visível a quem recebe o status, e
`recordHistorySample` é aberto por desenho (o agendador de
1/minuto não tem identidade de dono; ele só tenta gravar a
amostra do minuto, com as travas de frescor, e devolve
gravou/motivo/contagem — nenhum valor nem histórico). Cópias
públicas antigas do painel não têm essas travas: nelas, histórico
e status eram legíveis por qualquer chamador.

Frescor: `sensor_state.received_at` é o instante da **medição**
(`epoch` da placa, ou idade reportada), não da última releitura do
estado retido — reler o retido atualiza payload/disponibilidade,
mas nunca renova a idade. O status expõe `measured_at`,
`reading_age_s` (idade real agora) e `stale` (`health="stale"` ou
idade > 60 s); o banner de offline e o de leitura velha usam
`measured_at`.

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
  `display=on`/`display=off`, `light=cal_dark`/`light=cal_light`/`light=cal_reset`, `night=auto`/`night=on`/`night=off` e `ota=<url-https>|<sha256>`,
  validados na placa e nunca retidos.
- Risco residual conhecido do OTA: comando OTA ao alcance de
  quem tiver a credencial MQTT, sem assinatura de firmware
  (ver "Atualização OTA"). Reset de credenciais só com acesso
  físico (BOOT por 10 s), sem comando remoto.

## Conferência rápida

1. Serial mostra o BME280 em `0x76`/`0x77`, o OLED em
   `0x3C`/`0x3D` (se ligado) e leituras plausíveis; a tela
   mostra temperatura, umidade, pressão e `W:OK M:OK`.
2. LED: vermelho → verde duas vezes → flash azul a cada 10 s.
3. Serial mostra Wi-Fi, NTP e `[MQTT] conectado`.
4. O estado retido aparece no MQTTY e no Painel do Clima, com
   `"firmware": "1.8.4"` e `"secrets_source": "nvs"` (na boot da
   migração, `"secrets_h"`; na seguinte, `"nvs"`).
5. Desligar o Wi-Fi faz o LED voltar ao vermelho; religar repete
   o verde duas vezes e o azul.


## Movimento: MPU-6050 (v1.8.0–v1.8.4)

Sensor opcional no mesmo I2C (SDA GPIO8, SCL GPIO9), VCC em
3V3, AD0 em GND (endereço 0x68), INT no GPIO5 reservado — a
leitura é por polling a 200 Hz em tarefa FreeRTOS própria, com
heartbeat no watchdog. Registradores diretos, sem biblioteca
nova; ausência do módulo não derruba a estação (`mpu_ok=false`,
números zerados, `health` não degrada).

- **Clone `WHO_AM_I=0x74` (v1.8.1):** módulos vendidos como
  MPU-6050 nem sempre são o chip genuíno (`0x68`). O firmware
  aceita `0x68` e `0x74` (bit 0 reservado ignorado) e exige
  sanidade: mediana de |a| de 5 amostras pós-init entre 0,5 e
  1,5 g para virar `mpu_ok=true`. Outro ID continua ausente.
- **Baseline e bias:** baseline de repouso calibrável
  (`motion=calibrate`, persistida na NVS; botão na aba
  **Movimento** do painel, confirmação pelos contadores
  `motion_baseline_count`/`motion_calibrate_fail_count`).
  Bias do giroscópio aprendido só em repouso; valores
  publicados já são corrigidos.
- **Eventos:** mexida, inclinação e queda detectados e
  contados; estado/último evento/contadores vão no JSON de
  estado junto com aceleração x/y/z, giroscópio x/y/z,
  `mpu_temp_c` (temperatura interna do chip — nunca ambiente)
  e inclinação.
- **Dois toques (v1.8.2–v1.8.4):** alternam o OLED em ciclo
  clima → cubo 3D wireframe → nível de bolha/barras, 30 s por
  página, acordando em brilho normal mesmo no modo noturno ou
  com `display=off`. O ajuste fino veio de dado real do
  Serial: DLPF 94/98 Hz + amostragem 200 Hz (v1.8.3), limiar
  0,11 g, e fechamento do candidato pelo vale pós-pico sem
  esperar a cauda de ringing da protoboard (~700 ms), com
  impulso (jerk) aceitando o 2º toque mesmo com direção
  diferente (v1.8.4). Vibração contínua, ringing sozinho,
  balanço, mexida e queda não fecham o par (simulações no
  host, varredura seno sem falso positivo).
- **Serial:** `[MPU6050] ax=..g ay=..g az=..g gx=..°/s
  gy=..°/s gz=..°/s temp_chip=..°C estado=.. tilt=..` cerca de
  1×/s (ausente no máximo 1×/30 s) e linhas de candidato a
  toque com amplitude, jerk, duração, intervalo e motivo
  (`aceito_1o`, `aceito_2o_double`, `rejeitado_fraco`,
  `rejeitado_ringing`, `rejeitado_direcao` etc.).
