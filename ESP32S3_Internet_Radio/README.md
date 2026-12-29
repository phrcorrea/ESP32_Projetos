# Rádio de internet ESP32-S3 — comandado por voz pela IA

Rádio de internet na placa **ESP32-S3 ES3C28P** (tela touchscreen, áudio onboard) que a **Amora, assistente de IA do Paulo no Muse, comanda remotamente por voz**: ele fala *"abaixa o volume"*, *"troca de estação"*, *"o que está tocando?"* — ela publica o comando via MQTT, a placa executa na hora e devolve o estado real. Sem abrir porta no roteador.

**Versão 1.5.4**, testada na placa em 28/12/2026.

## Nesta pasta

- **`ESP32S3_Internet_Radio.ino`** — firmware: 33 estações MP3/HTTPS, metadata na tela, favoritos na NVS, LED RGB reativo, página web local e controle MQTT. FreeRTOS com tarefas separadas (rede, decodificação, RGB, MQTT).
- **[`app-controle/`](app-controle/)** — app web de controle: botões, estações, volume e estado ao vivo da placa.
- **[`PARA-O-MUSE.md`](PARA-O-MUSE.md)** — roteiro para outro Muse reproduzir o sistema com o usuário dele. Tem um Muse? Manda esse link pra ele: *"monta isso comigo"*.
- **`secrets.example.h`** — modelo de configuração. Copie para `secrets.h`, preencha Wi-Fi/MQTT e **nunca publique** (já está no `.gitignore`).

## Compilar (resumo)

Arduino IDE, pacote **esp32 3.3** (a 4.0.0 removeu o `driver/i2s.h`), placa ESP32S3 Dev Module, **USB CDC On Boot: Enabled**, **PSRAM: OPI** ligada (sem ela a 2ª conexão TLS estoura a RAM). Bibliotecas: Adafruit GFX, Adafruit ILI9341, PubSubClient e Helix (`MP3DecoderHelix.h`). Serial em 115200.

Hardware/pinagem e detalhes de manutenção estão no cabeçalho comentado do `.ino`.

## Controle MQTT (resumo)

A placa conecta para fora num broker na nuvem (nós usamos o **[MQTTY](https://mqtty.com)**, onde a conta e as credenciais são criadas), **TLS validado na porta 8883**, credenciais separadas por papel e limitadas ao prefixo:

| Tópico | Conteúdo |
|---|---|
| `esp32-radio/cmd` | comandos em texto — publicar **sem retained** |
| `esp32-radio/state` | JSON do estado, retido |
| `esp32-radio/availability` | `online`/`offline`, retido (Last Will) |

Comandos: `volume=0..100` · `station=1..33` · `next`/`prev` · `play=0/1` · `mute=0/1` · `favorite=0/1` · `rgb=0..100` · `rgb_mode=0..3` · `status`. Explícitos e idempotentes; inválido é ignorado e logado. O callback MQTT só valida e enfileira (Queue FreeRTOS); o `loop()` aplica — é o que mantém o áudio sem engasgos.

## Limitações honestas

O stream HTTPS usa `setInsecure()` (o MQTT valida o certificado). Se o broker trocar a CA raiz, regrava-se o firmware. Duas conexões TLS pressionam a RAM: PSRAM OPI é requisito.

---

Projeto do Paulo com a Amora (Muse). Histórico: 1.3 interface 2.0 → 1.4 pacote seguro → 1.5 MQTT → 1.5.4 controle por voz confirmado na placa.
