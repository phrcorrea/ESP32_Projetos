# Rádio de internet ESP32-S3 (ES3C28P)

Rádio de internet para a placa **ESP32-S3 ES3C28P**, com tela touchscreen, áudio onboard, controle pela rede local e **controle remoto via MQTT** — a placa conecta para fora num broker na nuvem, então dá para comandar de qualquer lugar sem abrir porta no roteador.

## O diferencial: a IA comanda o rádio por voz

Este projeto foi feito para a **Amora, a assistente de IA do Paulo no Muse**, acessar e comandar o rádio **remotamente, por comandos de voz**. O Paulo fala — *"Amora, abaixa o volume"*, *"troca de estação"*, *"pausa aí"* — e ela publica o comando no broker MQTT; a placa executa na hora e devolve o estado, então ela também sabe responder *"o que está tocando agora?"* lendo o estado real da placa. Sem abrir porta no roteador, sem aplicativo intermediário: a inteligência artificial vira o controle remoto do aparelho, de qualquer lugar.

O conjunto tem duas metades, as duas nesta pasta:
- **Firmware** (este README + o `.ino`): o rádio na placa ESP32-S3, escutando comandos MQTT validados e publicando o estado.
- **[`app-controle/`](app-controle/)**: o aplicativo web de controle, com botões e estado ao vivo, para comandar também pela tela.
- **[`PARA-O-MUSE.md`](PARA-O-MUSE.md)**: roteiro para outro Muse reproduzir o sistema inteiro com o usuário dele — broker, firmware, conector com token no cofre, app e voz, com as regras de segurança e as armadilhas. Tem um Muse? Manda o link desse arquivo pra ele e pede: *"monta isso comigo"*.

Versão atual: **1.5.4**, compilada, gravada e testada na placa em 28/12/2026, incluindo o controle remoto (volume, próxima estação e pausa respondendo rápido).

## O que ele faz

- 33 estações de rádio MP3 via HTTPS, com metadata (artista/título) na tela
- Tela LCD ILI9341V 320×240 com touch FT6336G: player, lista de estações, barra de volume por toque, sem piscadas (atualização diferencial)
- Áudio pelo codec onboard ES8311 + amplificador, com buffer e reconexão automática
- Favoritos salvos na memória da placa (NVS), com modo "só favoritos"
- LED RGB WS2812 reativo ao áudio (ritmo, graves ou rainbow)
- Página web de controle na rede local: `http://<IP_DA_PLACA>/` (o IP aparece na tela)
- Controle remoto via MQTT com TLS (detalhes abaixo)
- FreeRTOS de verdade: tarefa de rede, tarefa de decodificação, tarefa do RGB e tarefa MQTT em núcleos/prioridades separados

## Hardware

Placa ES3C28P (ESP32-S3 com display, touch e codec onboard). Pinagem usada pelo código:

| Periférico | Pinos |
|---|---|
| LCD ILI9341V | CS=10, DC=46, SCK=12, MOSI=11, MISO=13, BL=45 |
| Touch FT6336G | I2C 0x38, SDA=16, SCL=15, RST=18, INT=17 |
| Codec ES8311 | I2C 0x18 (SDA=16, SCL=15); I2S MCLK=4, BCLK=5, WS=7, DOUT=8 |
| Amplificador | GPIO1 (ativo em nível baixo) |
| LED RGB WS2812 | GPIO42 |

## Como compilar

1. **Arduino IDE** com o pacote de placas **esp32 na versão 3.3** — a 4.0.0 removeu o driver legado `driver/i2s.h` que este código usa.
2. Placa: **ESP32S3 Dev Module**, com **USB CDC On Boot: Enabled** (para enxergar o Serial) e **PSRAM: OPI PSRAM** ligada. Sem a PSRAM, a segunda conexão TLS (MQTT) estoura a RAM interna (`SSL - Memory allocation failed`).
3. Bibliotecas (Gerenciador de Bibliotecas): **Adafruit GFX**, **Adafruit ILI9341**, **PubSubClient** (Nick O'Leary) e a biblioteca **Helix** que fornece `MP3DecoderHelix.h`.
4. Copie `secrets.example.h` para `secrets.h` na mesma pasta do `.ino` e preencha seu Wi-Fi (e o MQTT, se for usar o controle remoto). **Nunca publique o `secrets.h`** — ele já está no `.gitignore`. Sem ele, o firmware compila com valores de exemplo e o rádio funciona sem controle remoto.
5. Compile, grave e abra o Monitor Serial em **115200 baud**.

## Controle remoto via MQTT

A placa conecta **para fora**, num broker MQTT na nuvem com **TLS validado na porta 8883** (CA raiz embutida, sem `setInsecure()` no MQTT; NTP sincroniza o relógio antes, senão a validação do certificado falha). Quem está fora publica comandos no broker; a placa executa pelos mesmos caminhos do touch e da página web e publica o estado de volta.

Use qualquer broker MQTT com TLS que permita credenciais separadas e limitadas a um prefixo de tópicos (o projeto foi testado com o MQTTY). Crie **duas credenciais**: uma para a placa (vai no seu `secrets.h`) e outra para quem comanda. Preencha `MQTT_HOST`, `MQTT_PORT 8883`, `MQTT_USERNAME`/`MQTT_PASSWORD` e, se quiser, `MQTT_TOPIC_PREFIX` (padrão `esp32-radio`).

### Tópicos

| Tópico | Quem publica | Conteúdo |
|---|---|---|
| `esp32-radio/cmd` | quem comanda | comando em texto (abaixo) |
| `esp32-radio/state` | placa | JSON do estado, **retido** |
| `esp32-radio/availability` | placa/broker | `online` / `offline`, retido (Last Will) |

⚠️ Publique comandos **sem retained**. Comando retido é reentregue a cada reconexão da placa e executaria de novo (um `next` retido trocaria de estação a cada queda de Wi-Fi).

### Comandos (publicar em `esp32-radio/cmd`)

Texto simples e explícito; repetir o mesmo comando não quebra nada. Comando inválido é ignorado e logado no Serial.

| Comando | Efeito |
|---|---|
| `volume=0..100` | volume em % |
| `station=1..33` | estação, 1-based como o "20 / 33" da tela |
| `next` / `prev` | próxima/anterior (respeita o modo favoritos) |
| `play=0` / `play=1` | pausa / toca |
| `mute=0` / `mute=1` | mudo desligado/ligado |
| `favorite=0` / `favorite=1` | desfavorita/favorita a estação atual |
| `rgb=0..100` | intensidade do LED RGB |
| `rgb_mode=0..3` | 0 desligado, 1 ritmo, 2 graves, 3 rainbow |
| `status` | republica o estado na hora |

O estado (`esp32-radio/state`) é um JSON retido com estação, nome, gênero, artista, título, volume, tocando/mudo/favorito, buffer, RGB, IP local e heap livre. Publica ao conectar, quando algo relevante muda e a cada 15 s como heartbeat.

### Como funciona por dentro

- `mqttTask` própria no FreeRTOS (núcleo 0, prioridade abaixo da tarefa que alimenta o áudio, stack grande por causa do handshake TLS), com reconexão em backoff.
- O callback MQTT **nunca** chama função de tela/áudio: ele valida o texto e enfileira numa **Queue do FreeRTOS**; o `loop()` retira da fila e aplica. É o padrão que mantém o áudio sem engasgos.
- `clientId` único derivado do MAC; Last Will publica `offline` retido se a placa cair sem avisar.

## Histórico resumido

- **1.0–1.2** — Adaptação para os periféricos onboard da ES3C28P, LCD/touch, correções de áudio I2S e tela sem flicker.
- **1.3** — Interface gráfica 2.0: novo player, barra de volume por toque, rolagem de metadata.
- **1.4** — Pacote seguro: timeout de Wi-Fi, segredos em `secrets.h`, página web segura, validação de argumentos, favoritos com limite único.
- **1.5** — Controle remoto via MQTT com TLS validado, fila FreeRTOS entre callback e `loop()`.
- **1.5.1–1.5.4** — Ajustes até o controle remoto confirmado na placa (broker MQTTY, PSRAM OPI, respostas rápidas).

## Limitações honestas

- O cliente HTTPS do stream de áudio usa `setInsecure()` (TLS sem validação de certificado). O MQTT, ao contrário, valida.
- Se o broker trocar a CA raiz um dia, o certificado embutido precisa ser trocado e o firmware regravado.
- Duas conexões TLS simultâneas (stream + MQTT) pressionam a RAM: a PSRAM OPI ligada é requisito, não enfeite. O Serial loga heap livre e folga de stack periodicamente.

---

Projeto pessoal do Paulo, desenvolvido em parceria com a Amora (assistente Muse). Código comentado em português, com a documentação de manutenção no cabeçalho do `.ino`.
