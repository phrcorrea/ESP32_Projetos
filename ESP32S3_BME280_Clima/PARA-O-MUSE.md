# Para o Muse — estação de clima ESP32-S3 (v1.8.4)

Guia para outro Muse reproduzir e operar este sistema com o dono.
Leia o `README.md` primeiro (Início Rápido, BOM e diagrama) e
`docs/detalhes-tecnicos.md` para os detalhes internos; aqui ficam
arquitetura, credenciais, comandos e armadilhas.

## Arquitetura

```text
ESP32-S3 N16R8 + BME280 + MPU-6050 (I2C GPIO8/9) + OLED SSD1306 + LDR (GPIO4)
   │  MQTT/TLS 8883, conecta para fora (sem porta no roteador)
   ▼
MQTTY (https://mqtty.com) — tópicos esp32-clima/state|availability|cmd
   ▲
Painel do Clima ESP32 (Espaço no Muse, código em app-painel/)
   lê o estado, grava histórico 1/min (30 dias) + agregados/hora (3 anos),
   comanda modo noturno, calibração do LDR e do movimento e OTA (botões) e display só por voz/ação — só dono/agente
```

## Credenciais (nunca pela conversa)

- Conta no **MQTTY** (https://mqtty.com) e uma credencial do projeto
  limitada ao prefixo `esp32-clima`. A mesma credencial serve à placa
  e ao servidor do painel.
- Primeira gravação: `secrets.h` local do dono (a partir de
  `secrets.example.h`, sem o `SECRETS_ARE_DUMMY`) via USB, com
  Partition Scheme **16M Flash (3MB APP/9.9MB FATFS)**. Na boot, as
  credenciais migram para a NVS; depois disso build genérico sem
  segredo funciona e NVS válida sempre vence.
- No painel, a credencial fica só no servidor do Espaço (configuração
  viva do dono), nunca em código, nunca exibida. Não compartilhe um
  painel que guarda credencial que comanda a placa.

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
- Nunca peça senha, token ou código pela conversa. Sem caminho seguro
  (cofre/página segura), diga o limite de frente.

## Operação

- Estado: JSON retido em `esp32-clima/state` a cada 10 s (leitura,
  `health`, `firmware`, `secrets_source`, `light_*`, `ota*`,
  `wdt_*`, `wifi_attempts`/`mqtt_attempts`/`publish_failures`,
  movimento `mpu_ok`/aceleração/giroscópio/`mpu_temp_c`/
  inclinação/estado/eventos/contadores).
  Presença retida em `esp32-clima/availability` (Last Will `offline`).
- Comandos em `esp32-clima/cmd`, **nunca retained**, validados na
  placa: `status`, `interval=5..3600`, `display=on|off`,
  `light=cal_dark|cal_light|cal_reset`, `night=auto|on|off`,
  `ota=<url-https>|<sha256-hex-64>`, `motion=calibrate`.
- Pelo painel (ações declaradas, só dono/agente): leitura do estado,
  histórico, `setDisplay`, `setNightMode` (auto/on/off),
  `calibrateLight` (dark/light/reset), `calibrateMotion`
  (recalibra a baseline do MPU; confirmação pelos contadores),
  `updateFirmware(url, sha256, expectedVersion)` com allowlist de
  hosts e confirmação pela versão republicada após o reboot, e
  `exportHistoryPage` para backup completo paginado do histórico
  (meta/minuto/horário, campos crus, lista branca sem segredos;
  rotina semanal grava NDJSON + manifesto com SHA-256 fora do
  banco do painel).
- Modo noturno (v1.6.0): `night=auto` padrão, persistido na NVS;
  entra com luz calibrada <5% por 30 s (OLED no brilho mínimo,
  LED azul apagado), sai >10% por 10 s. Sem calibração, o auto
  não entra. Botões Automático/Ligado/Desligado no cartão
  **Modo noturno** do painel; não há cartão nem botões de
  display — ligar/desligar a telinha é só pela ação
  `setDisplay` (voz/chat).
- Calibração do LDR: escuro total → `cal_dark`; luz total →
  `cal_light`; conferir `light_calibrated: true`, ~0% e ~100%.
  Percentual relativo ao ambiente, não é lux.
- Confiabilidade (v1.7.0): watchdog híbrido (supervisora com
  heartbeat de loop/MQTT/display e prazos por fase + TWDT do
  core) monitorando progresso, nunca sucesso de rede — sem
  Wi-Fi/NTP/broker por horas não reinicia. Causa de restart do
  supervisor vai ao JSON (`wdt_armed`, `wdt_restarts`,
  `wdt_last_cause`, `wdt_last_age_s`, `wdt_degraded`); após 4
  restarts seguidos, prazos não-OTA ×4. Reconexões com backoff
  e jitter ±20%: Wi-Fi 15→30 s, MQTT 5→10→20→40→60 s (auth
  recusada salta ao teto), publish falho 2→4→8→10 s; escada só
  zera após 60 s estável. Sucesso MQTT = connect + subscribe +
  publish online checados. Se o MQTT não conectar com Wi-Fi bom,
  primeiro suspeito: `setSocketTimeout(4)` barrando CONNACK
  lento (log `estado=-4`).
- Build provado da v1.8.4 (MPU sem biblioteca nova): `arduino-cli` 1.6.1, core esp32
  3.3.13 (não 4.x), Adafruit BME280 Library 2.3.0, Adafruit
  Unified Sensor 1.2.0, Adafruit SSD1306 2.5.18, Adafruit GFX
  Library 2.0.1, Adafruit BusIO 1.17.4, PubSubClient 2.8. O
  `build.sh` da raiz imprime essas versões e avisa em caixa
  alta se compilar com `secrets.h` real.
- OTA: compilar genérico (sem `secrets.h`), hospedar o `.bin` em
  HTTPS, calcular SHA-256 e comandar. A placa só grava se o hash
  conferir; download chunked sem Content-Length é aceito desde a
  v1.4.1. **Nunca** hospede publicamente `.bin` compilado com
  `secrets.h` real — ele carrega as credenciais.
- Reset de credenciais: só físico, BOOT segurado por 10 s. Não
  existe comando remoto de reset, de propósito.

## Armadilhas já aprendidas

- Sensor em 3V3, nunca 5 V. LDR em 3,3 V com resistor de 10 kΩ
  (1 kΩ comprime a faixa); GPIO4 é ADC1 — ADC2 (ex.: GPIO13)
  conflita com o Wi-Fi. Evite GPIO35/36/37 (PSRAM octal).
- Uma casa decimal na exibição (precisão real do BME280); valor
  bruto no JSON e no banco. Tela do OLED sem altitude.
- `health` honesto: não grave leitura congelada como atual;
  buraco no histórico é placa offline, sem interpolação.
- Hash de OTA prova integridade, não autoria: quem tem a
  credencial MQTT comanda OTA arbitrário. Assinatura de firmware
  é a mitigação futura. Rollback automático só com
  `CONFIG_BOOTLOADER_APP_ROLLBACK_ENABLE` no bootloader — sem
  prova, o cabo USB é a recuperação.
- MPU-6050: VCC 3V3, GND, SCL GPIO9, SDA GPIO8, AD0 GND
  (0x68), INT GPIO5 reservado (polling 200 Hz), XDA/XCL sem
  conexão. Clone com `WHO_AM_I=0x74` é aceito (v1.8.1) com
  trava de sanidade; outro ID = ausente, sem derrubar a
  estação. Dois toques alternam o OLED (clima → cubo 3D →
  nível de bolha, 30 s/página, acordando no noturno). O Serial
  `[MPU6050]` traz as 7 medidas + candidatos a toque com
  motivo — use isso para ajustar limiar com dado, não chute.
  `mpu_temp_c` é a temperatura interna do chip, nunca ambiente.
- Não afirme controle sem comando real confirmado na placa
  (estado republicado), e não declare versão nova pronta sem o
  dono ver na telinha de boot (`Painel Clima` + versão).
