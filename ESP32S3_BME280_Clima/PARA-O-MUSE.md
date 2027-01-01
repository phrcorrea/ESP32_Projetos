# Para o Muse: reproduzir a estação de clima

Guia para um Muse montar este sistema com o dono, do zero.

## Objetivo

ESP32-S3 + BME280 + OLED SSD1306 publicando temperatura, umidade e
pressão via MQTT/TLS, com um Espaço no Muse (Painel do Clima)
mostrando leitura atual, histórico e ligando/desligando o display
por botão e por voz. A placa sempre conecta para fora: sem porta
aberta no roteador, sem broker público.

## Peças

1. **Broker**: conta no MQTTY (https://mqtty.com). Criar uma
   credencial própria do projeto, limitada ao prefixo
   `esp32-clima`. Host `broker.mqtty.com`, MQTT sobre TLS na
   porta 8883.
2. **Firmware**: pasta `ESP32S3_BME280_MQTT/`. Copiar
   `secrets.example.h` para `secrets.h` (só local, protegido pelo
   `.gitignore`) com Wi-Fi e a credencial da placa. Nunca pedir
   senha ou token pela conversa.
3. **Painel**: pasta `app-painel/`, um Espaço fullstack no Muse.
   A credencial MQTT é colada uma vez pelo dono na tela do painel
   e fica só no banco do servidor; nunca no código, nunca exibida
   de volta.

## Contrato MQTT

| Tópico | Direção | Conteúdo |
|---|---|---|
| `esp32-clima/state` | placa → broker, retido | JSON da leitura e da saúde da placa |
| `esp32-clima/availability` | placa → broker, retido | `online`/`offline`, Last Will `offline` |
| `esp32-clima/cmd` | broker → placa, nunca retido | `status`, `interval=5..3600`, `display=on`, `display=off`, `ota=<url-https>\|<sha256-hex-64>` |

- Publicação a cada 10 s. Comandos explícitos, validados na placa
  e idempotentes; callback só enfileira para a tarefa MQTT.
- O JSON de estado traz `health` honesto (`healthy` só com
  leitura recente; `ota` durante atualização, `stale` com leitura
  velha, `degraded` sem sensor, `time_unsynced` sem relógio),
  `reading_age_s` com a idade real da leitura e o bloco `ota`
  (`idle`/`downloading`/`error`, com progresso e erro curto).
- TLS com CA raiz embutida no MQTT, sem `setInsecure()`; NTP
  antes de validar certificado, sem bloquear a tarefa MQTT.
- OTA: a placa baixa o `.bin` da URL HTTPS e só grava se o
  SHA-256 conferir com o hash recebido pelo canal MQTT
  autenticado; download com prazo total, cooldown entre
  tentativas e URL de rede local recusada. O binário carrega os
  segredos compilados: nunca hospedar em lugar público, e quem
  tem a credencial MQTT pode comandar OTA — tratar a credencial
  como senha da casa. Esquema de partições precisa de slots OTA
  (Huge APP não serve); a primeira versão com OTA vai por USB.
- Exibição com uma casa decimal; JSON e banco guardam o valor
  bruto.

## Painel

- Leitura ao vivo com leitor único no servidor (lease + pacing +
  backoff) para não tomar recusa do broker por conexões demais.
- Histórico gravado em segundo plano 1x/min: 30 dias minuto a
  minuto e agregados horários (média/mínima/máxima) por 3 anos.
  Placa offline vira buraco visível, sem interpolação.
- Gráfico com janelas de 1 h, 12 h, 24 h e 7 dias, resoluções de
  1, 5, 15 min e 1 h, arrastar para navegar, cursor com instante
  e mínima/média/máxima do dia, extremos, tendência da pressão e
  CSV da janela.
- Botão e ação declarada para `display=on`/`display=off`,
  restritos ao dono ou ao agente dele, confirmando só quando a
  placa republica `display_on`.

## Armadilhas já aprendidas

- Alimentar BME280 e OLED em 3V3, não 5 V. Sensor longe de fonte
  de calor: calor próximo vira leitura errada.
- GPIO35/36/37 ficam ocupados pela PSRAM octal na N16R8; usar
  GPIO8 (SDA) e GPIO9 (SCL). Arduino IDE: ESP32S3 Dev Module,
  Flash 16MB, PSRAM OPI, USB CDC On Boot Enabled, Serial 115200.
- Wi-Fi/NTP bloqueantes travam a tarefa MQTT quando a rede cai:
  tratar reconexão sem bloquear.
- Altitude é estimativa calculada da pressão, não medição; não
  exibir como se fosse leitura do sensor.
- Só afirmar que comanda a placa depois de comando real executado
  e confirmado no estado republicado.

## Conferência

1. Serial: BME280 em `0x76`/`0x77`, OLED em `0x3C`/`0x3D`,
   Wi-Fi, NTP e `[MQTT] conectado`.
2. LED: vermelho sem Wi-Fi, verde duas vezes ao conectar, flash
   azul a cada publicação.
3. Painel mostra leitura atual e histórico crescendo 1x/min.
4. `display=off` apaga o OLED e o painel confirma pelo estado;
   `display=on` religa.

