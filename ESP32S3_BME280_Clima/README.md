# Estação de clima ESP32-S3 + BME280 + LDR + MPU-6050 — v1.8.4

Estação de clima doméstica: uma ESP32-S3 lê temperatura, umidade,
pressão barométrica, iluminação ambiente e movimento
(mexida, inclinação, queda e dois toques, via MPU-6050) e
publica tudo via
MQTT com TLS. Um painel web (Espaço **Painel do Clima ESP32** no
Muse) mostra a leitura atual, guarda o histórico (1 medição por
minuto por 30 dias e agregados por hora por 3 anos) e comanda a
estação: modo noturno, calibração da luz e do movimento e
atualização de
firmware pelo ar (OTA). O display liga/desliga só por voz/ação
(`setDisplay`), sem botões no painel.

A placa sempre conecta **para fora**: nenhuma porta precisa ser
aberta no roteador e nenhum dado fica exposto na rede local.

![Captura real do Painel do Clima](docs/img/painel.svg)

*Captura real do painel: leitura atual, iluminação calibrada e
histórico.*

![Simulação da tela do OLED](docs/img/oled-simulacao.svg)

*Simulação da tela do OLED da estação (não é foto): temperatura,
umidade e pressão em fonte grande, iluminação e estado
Wi-Fi/MQTT no topo.*

## Início rápido — usar o projeto

1. **Monte** conforme a lista de materiais e o diagrama abaixo.
   Tudo em **3V3** — nunca 5 V no sensor nem no divisor do LDR.
2. **Crie a conta no broker**: [MQTTY](https://mqtty.com) e uma
   credencial do projeto limitada ao prefixo `esp32-clima`.
3. **Compile e grave** (primeira vez, via USB):
   - Arduino IDE (ou `arduino-cli` 1.6.1, ver `build.sh`) com o
     core **esp32 3.3.13** e as bibliotecas nas versões provadas
     da v1.8.4 (o MPU-6050 não pede biblioteca nova): **Adafruit BME280 Library 2.3.0**,
     **Adafruit Unified Sensor 1.2.0**, **Adafruit SSD1306
     2.5.18**, **Adafruit GFX Library 2.0.1**,
     **Adafruit BusIO 1.17.4** e **PubSubClient 2.8**.
   - Copie `ESP32S3_BME280_MQTT/secrets.example.h` para
     `secrets.h`, preencha Wi-Fi e credencial MQTT e **apague a
     linha `#define SECRETS_ARE_DUMMY 1`**. Na primeira boot as
     credenciais migram para a NVS da placa; depois disso o
     `secrets.h` pode sair e builds genéricos sem segredo
     funcionam (inclusive OTA). O `secrets.h` é só seu: nunca
     compartilhe nem versione.
   - Placa **ESP32S3 Dev Module**, **Flash Size: 16MB**,
     **PSRAM: OPI PSRAM**, **USB CDC On Boot: Enabled**,
     **Partition Scheme: 16M Flash (3MB APP/9.9MB FATFS)**.
     Grave e confira o Monitor Serial em **115200**: a telinha
     mostra `Painel Clima` + a versão no boot.
4. **Calibre a luz**: com o LDR no local definitivo, escuro
   total → comando `light=cal_dark`; luz total →
   `light=cal_light` (pelo painel ou em `esp32-clima/cmd`, sem
   retained). Confira ~0% apagado e ~100% aceso. O percentual é
   relativo ao ambiente, não é lux.
5. **Use o painel**: leitura atual, gráfico do histórico,
   cartão **Iluminação**, cartão **Modo noturno**, aba
   **Movimento** (sinais do MPU-6050 e recalibração da
   baseline) e saúde da placa. Dois toques na protoboard
   alternam o OLED: clima → cubo 3D → nível de bolha, 30 s
   por página. Ligar/desligar a telinha é só por voz/ação
   (`setDisplay`), sem botões no painel.

**Modo noturno automático (v1.6.0):** com a luz calibrada abaixo
de 5% por 30 s, o OLED vai ao brilho mínimo e o LED azul de
publicação apaga; acima de 10% por 10 s, volta ao normal.
Botões Automático/Ligado/Desligado no cartão **Modo noturno**
(comando `night=auto|on|off`, guardado na placa).

**Confiabilidade (v1.7.0):** watchdog de aplicação monitorando o
progresso das tarefas (loop, MQTT e display, com prazos por fase
e o TWDT do core como rede de segurança) e reconexões Wi-Fi/MQTT
com espera progressiva e jitter — queda longa de rede ou do
broker não reinicia a placa nem martela reconexões; ela volta
sozinha quando o serviço retorna. O estado publica os campos
`wdt_*` e os contadores de tentativas. Detalhes em
[`docs/detalhes-tecnicos.md`](docs/detalhes-tecnicos.md).

**Movimento (v1.8.0–v1.8.4):** o MPU-6050 (opcional, mesmo
I2C, sem biblioteca nova) detecta mexida, inclinação e queda,
conta os eventos e reconhece **dois toques** na protoboard,
que alternam o OLED entre clima, cubo 3D e nível de bolha
(30 s por página, acordando o display mesmo no modo noturno).
A baseline é calibrável (`motion=calibrate`, botão na aba
**Movimento** do painel) e o Serial mostra a linha
`[MPU6050]` com as 7 medidas (aceleração x/y/z, giroscópio
x/y/z corrigido e temperatura interna do chip — não é
temperatura ambiente), além dos candidatos a toque com o
motivo de aceite/recusa. Módulos clone com `WHO_AM_I=0x74`
são aceitos (v1.8.1) com trava de sanidade de gravidade.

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

## Lista de materiais (BOM)

| Item | Especificação exata | Observações |
|---|---|---|
| Placa | **ESP32-S3 N16R8** (16 MB flash, 8 MB PSRAM octal), LED RGB na placa | Evite GPIO35/36/37 (PSRAM). Alimentação USB/fonte 5 V |
| Sensor de clima | Módulo **BME280** I2C (temperatura, umidade, pressão) | Chip é 3,3 V: alimente em **3V3**, mesmo se o módulo anunciar 5 V. Endereço 0x76 (SDO→GND) ou 0x77. [Página oficial Bosch](https://www.bosch-sensortec.com/en/products/environmental-sensors/humidity-sensors-bme280) |
| Display (opcional) | **OLED SSD1306 I2C 0,96" 128x64**, 4 pinos (VCC/GND/SDA/SCL) | Endereço 0x3C ou 0x3D (o firmware procura os dois). Confira a ordem dos pinos na serigrafia — varia entre módulos. Alimente em 3V3 |
| Sensor de luz | **LDR comum** (fotoresistor, ex.: GL5528 ou similar) | Sem polaridade. Fica exposto à luz do ambiente |
| Resistor | **10 kΩ** (1/4 W serve) | Divisor do LDR. 1 kΩ funciona, mas comprime a faixa e perde resolução na penumbra |
| Sensor de movimento (opcional) | Módulo **MPU-6050** (acelerômetro + giroscópio) I2C, endereço 0x68 (AD0→GND) | Alimente em **3V3**. Clones que respondem `WHO_AM_I=0x74` são aceitos desde a v1.8.1. Sem o módulo, a estação funciona normalmente (`mpu_ok=false`) |
| Ligação | Jumpers macho-fêmea e protoboard (ou solda) | Mantenha o BME280 longe do calor da placa/roteador; MPU firme e deitado na protoboard |

Sem link de compra de propósito: qualquer módulo que bata com a
especificação acima serve; o que quebra montagem é tensão errada
(5 V no BME280) e pino errado, não a loja.

## Diagrama de ligação

![Diagrama de ligação](docs/img/diagrama-ligacao.svg)

![Foto real da montagem na protoboard](docs/img/montagem-real.svg)

*Foto real da montagem, da esquerda para a direita: ESP32-S3
N16R8 (USB conectado), OLED SSD1306 no centro mostrando
temperatura, umidade e pressão, LDR com o resistor de 10 kΩ logo
acima/à direita do OLED e o módulo BME280 roxo à direita, longe
do calor da placa.*

![Foto real da montagem, segundo ângulo](docs/img/montagem-real-2.svg)

*Segundo ângulo da mesma montagem, mais de frente: o LDR em pé
com o resistor de 10 kΩ ao lado, o OLED mostrando 29,1 °C e
63,2 %UR e o módulo GY-BME280 à direita, com os pinos
VCC/GND/SCL/SDA/CSB/SDO legíveis.*

| Ligação | Vai para |
|---|---|
| BME280 VIN/VCC, OLED VCC | **3V3** |
| BME280 GND, OLED GND | **GND** |
| BME280 SDA, OLED SDA | **GPIO8** (I2C em paralelo) |
| BME280 SCL, OLED SCL | **GPIO9** |
| BME280 CSB (se existir) | 3V3 (seleciona I2C) |
| BME280 SDO (se existir) | GND = 0x76; 3V3 = 0x77 |
| Um terminal do LDR | **3V3** |
| Outro terminal do LDR + resistor de 10 kΩ | **GPIO4** (ADC1) |
| Outro lado do resistor | **GND** |
| MPU-6050 VCC | **3V3** (nunca 5 V) |
| MPU-6050 GND | **GND** |
| MPU-6050 SCL | **GPIO9** (mesmo I2C) |
| MPU-6050 SDA | **GPIO8** (mesmo I2C) |
| MPU-6050 AD0 | **GND** (endereço 0x68) |
| MPU-6050 INT | **GPIO5** (reservado; a leitura é por polling) |
| MPU-6050 XDA/XCL | não conectar |

GPIO4 é ADC1 e convive com o Wi-Fi; ADC2 (ex.: GPIO13) conflita
com o rádio. Pressão perto de 920–935 hPa é normal em São Paulo
(altitude); a altitude publicada no estado/painel é estimativa
a partir da pressão — ela não aparece no OLED.

## Estrutura do repositório

```text
ESP32S3_BME280_MQTT/   firmware v1.8.4 (.ino, config.h, motion_detector.h, oled_pages.h, secrets.example.h)
build.sh               compila com arduino-cli (versões fixadas, sem segredos)
app-painel/            código-fonte do Painel do Clima (Espaço no Muse)
docs/detalhes-tecnicos.md  MQTT, comandos, OTA, NVS, segurança, LED
docs/img/              diagrama, foto da montagem, captura do painel, simulação do OLED
PARA-O-MUSE.md         guia para outro Muse reproduzir e operar
```

## Desenvolver / contribuir

Detalhes internos — tópicos MQTT e JSON de estado, todos os
comandos, calibração, modo noturno, freios e riscos do OTA,
segredos na NVS, LED de diagnóstico e conferência rápida — estão
em [`docs/detalhes-tecnicos.md`](docs/detalhes-tecnicos.md).
Para reproduzir o sistema com um Muse, veja
[`PARA-O-MUSE.md`](PARA-O-MUSE.md).

Riscos declarados, sem maquiagem: o hash do OTA prova
integridade, **não autoria** — quem tiver a credencial MQTT do
projeto comanda OTA arbitrário (assinatura de firmware é a
mitigação futura). O `.bin` genérico (sem `secrets.h`) não
carrega segredo e pode ser público; build compilado com
`secrets.h` real carrega as credenciais e **nunca** vai para
hospedagem pública.

## Case 3D — pendente de medidas

Ainda não há arquivo STL/3MF: não temos as medidas conferidas da
montagem real (placa, módulos e posição do LDR/OLED variam), e
um case bonito com medida inventada só gera impressão errada.
Quando houver medidas, o desenho é um gabinete ventilado que
separe o BME280 do calor do ESP32-S3, com janela para o LDR e
recorte para o OLED. Contribuições com medidas reais são
bem-vindas.
