# Amora no ESP32-S3 — terminal de voz

Terminal de voz aperta-e-fala numa placa ESP32-S3 com tela, microfone e
alto-falante: toque rápido no botão BOOT inicia uma chamada de voz com a
assistente Amora (Muse) e a resposta sai falada no alto-falante da placa;
segurar o BOOT grava nota de voz com resposta em texto na tela.

Base: **SDK oficial Muse Gadgets** da Meta
(https://github.com/meta/muse-gadget-sdk), configuração da placa
Freenove FNK0104B, com a voz ao vivo experimental do próprio SDK,
comando próprio de atualização OTA (`device.update`) e a identidade da
Amora na tela: nome no topo (fonte um pouquinho maior) e a gatinha
**desenhada lisa** sobre fundo preto, por formas suaves direto no
firmware, amostradas por pixel com antialias nas bordas — como o
personagem stock do SDK, só que liso e com a cara dela (frajola
sentada, faixa branca, olhos verdes, coleira vermelha com medalha
rosa, cachecol de cobra simplificado). Cabecinha virando para os
lados, piscar, olhar que passeia, boquinha que abre com a voz,
estrelinhas orbitando e coraçãozinhos no toque, sem pulo. Sem foto
na tela: cada quadro nasce do desenho, então não existe orelha
fantasma nem imagem sincronizada desatualizada para cobrir a Amora.
O histórico do
projeto está em [HISTORICO.md](HISTORICO.md) e o guia para outro Muse
reproduzir e operar o sistema está em [PARA-O-MUSE.md](PARA-O-MUSE.md).

## Hardware

Placa **ES3C28P** (ESP32-S3 N16R8: 16 MB de flash, 8 MB de PSRAM), o mesmo
desenho da **Freenove FNK0104B** suportada pelo SDK — pinagem conferida
pino a pino e provada na placa:

- LCD 2,8" 240x320 ILI9341: SCLK GPIO12, MOSI GPIO11, CS GPIO10, DC GPIO46,
  backlight GPIO45
- Touch capacitivo FT6336G (I2C 0x38): SDA GPIO16, SCL GPIO15, RST GPIO18,
  INT GPIO17
- Codec ES8311 (I2C 0x18), microfone analógico e alto-falante:
  I2S MCLK GPIO4, BCLK GPIO5, DIN GPIO6, DOUT GPIO8, WS/LRC GPIO7;
  amplificador GPIO1 (ativo em LOW)
- Botão BOOT (GPIO0) é o botão de falar

## Como compilar

Requer **ESP-IDF v6.0.3 exato** (outras versões não são suportadas pelo
SDK) e um clone de https://github.com/meta/muse-gadget-sdk. Aplique o
[`amora-voz.patch`](amora-voz.patch) sobre o commit `ac9724d` do SDK
(comando `device.update`, identidade desenhada da Amora na tela,
amarração tolerante do avatar e versionamento real em
`esp32/version.txt`) e compile **sem token**:

```sh
MUSE_CALLS=1 MUSE_SDK_TOKEN_FRAGMENT="" tools/muse/board.sh build fnk0104b
```

`MUSE_CALLS=1` liga a voz ao vivo experimental
(`CONFIG_MUSE_REALTIME_VOICE=y`). Nenhuma imagem deste projeto carrega o
token SDK: ele entra depois, direto na placa.

## Como gravar

- **Primeira vez** (placa sem o SDK): imagem mesclada gravada do offset
  `0x0` — ver [roteiros/roteiro-gravacao-sdk.md](roteiros/roteiro-gravacao-sdk.md).
- **Atualizações pelo cabo**: grave **só o aplicativo**, no offset
  `0x20000`, para preservar token, Wi-Fi e pareamento guardados na NVS:

```sh
python -m esptool --chip esp32s3 -p COMx -b 460800 --before default-reset --after hard-reset write-flash --flash-mode dio --flash-size keep --flash-freq 80m 0x20000 <imagem-do-app>.bin
```

Nunca grave imagem mesclada do offset 0 numa placa já pareada: ela
sobrescreve a região da NVS e apaga o pareamento.

## Token e pareamento

1. Gere o token SDK em https://gadgets.muse.ai (Account > SDK tokens),
   lendo os termos antes. Ele aparece uma única vez; guarde num lugar
   seguro seu. **Nunca cole o token numa conversa, repositório ou imagem.**
2. Provisione direto na placa pelo console serial (115200, fim de linha em
   **nova linha/LF**): envie a linha `>sdk_token=` seguida do token, sem
   espaços. A placa responde `@sdk_token ok` e reinicia com o token na NVS.
3. Conecte a placa ao Wi-Fi de casa e pareie pelo aplicativo Muse
   (Settings > Devices > Developer mode > **Allow community devices**;
   o aparelho aparece como `MuseGadget-XXXXXX`). Configure em rede
   confiável: aparelhos comunitários não têm verificação de fabricante.

## Uso

- **Toque rápido no BOOT**: inicia a chamada de voz ao vivo — fale sem
  segurar, a resposta sai falada. Apertar de novo encerra (também encerra
  após 45 s de silêncio ou 15 min). Ela não diz "alô" ao atender.
- **Segurar o BOOT**: nota de voz; ao soltar, a transcrição e a resposta
  em texto aparecem na tela, sem som.

## Atualização OTA própria

A imagem 1.1.0 em diante expõe o comando `device.update`, acionável só
pela sessão pareada do Muse (nenhuma URL é aceita da rede): a placa baixa
a imagem do aplicativo de uma URL HTTPS (release deste repositório),
grava no slot de reserva, mantém pareamento/Wi-Fi e reinicia na versão
nova. Imagem que não seja mais nova é recusada, salvo `force`. Provado
de ponta a ponta, inclusive baixando direto de asset de release do
GitHub. Detalhes em
[roteiros/roteiro-ota-amora.md](roteiros/roteiro-ota-amora.md).

## Limites conhecidos

- A voz ao vivo é **experimental** no SDK.
- Sem cancelamento de eco nesta placa: o microfone fecha enquanto a
  assistente fala — conversa por turnos, sem interromper por cima.
- Wake word ("Hey Muse") desligada por decisão do projeto: só grava com
  ação física e indicação na tela.
- Builds assinados com a chave de desenvolvimento do SDK, sem Secure Boot.

## O que tem aqui

- `diagnostico/` — firmware Arduino v0.1.1 que provou microfone e
  alto-falante isolados (gravar 5 s e tocar de volta), com medições.
- `amora-voz.patch` — a alteração completa sobre o SDK oficial (7
  arquivos): comando `device.update`, identidade desenhada lisa da
  Amora por formas suaves, amarração tolerante do
  avatar sincronizado e versionamento real.
- `roteiros/` — gravação inicial, versão com voz e OTA, passo a passo.
- `HISTORICO.md` — linha do tempo do projeto.
- `PARA-O-MUSE.md` — guia para outro Muse reproduzir e operar.
- As imagens compiladas (sem token) ficam nas releases do repositório,
  com tamanho e SHA-256 conferidos.
