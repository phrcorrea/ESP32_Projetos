# Rádio de internet ESP32-S3 — revisão 1.5

Controle remoto via MQTT sobre a revisão 1.4, sem tocar no caminho
de áudio validado (decoder, I2S, codec ES8311 e buffer) e mantendo
todas as correções da 1.4.

A placa conecta **para fora**, num broker MQTT na nuvem (HiveMQ
Cloud), com TLS validado na porta 8883. Quem está fora de casa
publica comandos no broker; a placa recebe, executa pelos mesmos
caminhos do touch e da página web, e publica o estado de volta.
Nada de abrir porta no roteador.

## Antes de compilar

1. Instale a biblioteca **PubSubClient** (Nick O'Leary) pelo
   Gerenciador de Bibliotecas do Arduino IDE
   (Ferramentas → Gerenciar Bibliotecas → buscar "PubSubClient").
   No Visual Studio Code com Arduino, a mesma biblioteca instalada
   pelo IDE é enxergada.
2. Copie `secrets.example.h` para `secrets.h`, na mesma pasta do
   `.ino`, e preencha Wi-Fi e MQTT. Não compartilhe o `secrets.h`.
   Sem ele (ou com `MQTT_HOST` no valor de exemplo), o firmware
   compila e o rádio funciona como na 1.4, só sem controle remoto.

## Criar o broker gratuito no HiveMQ Cloud

1. Acesse `console.hivemq.cloud`, crie a conta gratuita e confirme
   o e-mail.
2. Crie um cluster **Serverless** (plano gratuito). Ao terminar, a
   tela do cluster mostra o **host**, algo como
   `abcd1234.s1.eu.hivemq.cloud`. Esse é o seu `MQTT_HOST`;
   a porta TLS é **8883**.
3. Em **Access Management** (ou Credentials) do cluster, crie duas
   credenciais (usuário + senha forte):
   - uma para a **placa** (vai no seu `secrets.h`);
   - uma para a **Amora** (fica no cofre seguro do Muse; não
     passe a senha pela conversa).
4. Preencha o `secrets.h`: `MQTT_HOST`, `MQTT_PORT 8883`,
   `MQTT_USERNAME`/`MQTT_PASSWORD` da placa e, se quiser,
   `MQTT_TOPIC_PREFIX` (padrão `esp32-radio`).

## Tópicos

| Tópico | Quem publica | Conteúdo |
|---|---|---|
| `esp32-radio/cmd` | Amora / cliente de teste | comando em texto (abaixo) |
| `esp32-radio/state` | placa | JSON do estado, **retido** |
| `esp32-radio/availability` | placa/broker | `online` / `offline`, retido (Last Will) |

⚠️ Publique comandos **sem retained**. Comando retido é
reentregue pelo broker a cada reconexão da placa e executaria de
novo (um `next` retido trocaria de estação a cada queda de Wi-Fi).

## Comandos (publicar em `esp32-radio/cmd`)

Texto simples, explícito, sem alternância cega. Inválido é
ignorado e logado no Serial; nunca vira zero nem ação errada.

| Comando | Efeito |
|---|---|
| `volume=0..100` | volume em % |
| `station=1..33` | estação, 1-based como o "20 / 33" da tela |
| `next` / `prev` | próxima/anterior (respeita modo favoritos) |
| `play=0` / `play=1` | pausa / toca (repetir não reconecta à toa) |
| `mute=0` / `mute=1` | mudo desligado/ligado |
| `favorite=0` / `favorite=1` | desfavorita/favorita a estação atual (limite de 5 vale igual) |
| `rgb=0..100` | intensidade do LED RGB |
| `rgb_mode=0..3` | 0 desligado, 1 ritmo, 2 graves, 3 rainbow |
| `status` | republica o estado na hora |

O estado (`esp32-radio/state`) é um JSON retido com estação
(1-based), nome, gênero, artista, título, volume, playing, muted,
favorite, favoritesOnly, radioConnected, bufferPercent, rgbMode,
rgbIntensity, IP local e heap livre. Publica ao conectar, quando
algo relevante muda e a cada 15 s como heartbeat.

## Como funciona por dentro (a aula de filas)

- `mqttTask` própria: núcleo 0, prioridade 1 (abaixo da
  `networkTask`, que alimenta o áudio), stack de 16.384 bytes por
  causa do handshake TLS. Reconexão com backoff de 5 s até 60 s,
  só com Wi-Fi conectado e relógio sincronizado via NTP (sem hora
  certa, a validação do certificado TLS falha).
- O callback MQTT **nunca** chama função de UI/áudio/estado: ele
  valida o texto e enfileira um struct numa **Queue do FreeRTOS**
  (8 posições). O `loop()` retira da fila e aplica pelos mesmos
  caminhos dos handlers web/touch.
- TLS do MQTT valida o certificado do broker com a CA raiz
  ISRG Root X1 embutida no sketch (sem `setInsecure()`; o stream
  HTTPS continua como estava, isso é outro capítulo).
- `clientId` único derivado do MAC; Last Will publica `offline`
  retido se a placa cair sem avisar.

## Riscos e limites honestos

- **Heap:** já existe a conexão TLS do stream HTTPS; a segunda TLS
  do MQTT pressiona a RAM interna. O Serial loga heap livre,
  heap mínimo e folga de stack da `mqttTask` ao conectar e a cada
  60 s. O teste na placa precisa confirmar áudio sem engasgos com
  o MQTT conectado, inclusive durante reconexões.
- Esta revisão **não foi compilada nem testada na placa pela
  Amora** (sem Arduino IDE/bibliotecas no ambiente dela). Foram
  feitos: revisão do diff 1.4→1.5, teste unitário do parser de
  comandos compilado isolado, balanceamento de chaves e conferência
  de que não há credenciais nem `setInsecure()` novo no MQTT.
- Se o broker mudar de CA raiz um dia (hoje é Let's Encrypt), o
  certificado embutido precisa ser trocado e o firmware regravado.

## Teste sugerido na placa

1. Compilar e gravar com o `secrets.h` preenchido. No Serial
   (115200), conferir `[MQTT] Conectado em ...` e o log de heap.
2. No cliente web do HiveMQ (ou MQTT Explorer), conectar com a
   credencial da Amora, assinar `esp32-radio/#` e conferir
   `availability=online` e o JSON de estado retido.
3. Publicar (sem retained) `volume=30`, `station=20`, `next`,
   `play=0`, `play=1`, `mute=1`, `mute=0`, `rgb_mode=3`,
   `favorite=1` e um inválido (`volume=abc`, `station=99`):
   conferir efeito na placa, estado republicado e o log do
   inválido no Serial.
4. Ouvir o áudio por alguns minutos com MQTT conectado: sem
   engasgos? Conferir heap livre no log periódico.
5. Desligar o roteador por 1 minuto e religar: `availability`
   deve virar `offline` e depois `online`, o estado volta e
   nenhum comando antigo é reexecutado.
6. Repetir os testes da 1.4 (web, touch, favoritos) para confirmar
   que nada regrediu.
