# Roteiro — versão com voz falada (experimental), preservando o pareamento

Imagem do app: `muse-gadget-fnk0104b-voz-sem-token-2026-12-31.bin`
(2.428.928 bytes, SHA-256
`bab53c8f7abb8acb9c91faf69db3aee3844e3bfbd1a5aa05258212cad12ba8e6`).
Compilada do SDK oficial da Meta, commit `14f8952`, ESP-IDF v6.0.3, com
`CONFIG_MUSE_REALTIME_VOICE=y` (overlay oficial
`devices/sdkconfig.muse-realtime-voice`, via `MUSE_CALLS=1`) e **sem token**
(`CONFIG_GADGET_SDK_TOKEN=""`, conferido: nenhum token no formato real na
imagem).

## Por que gravar só o app

A tabela de partições (`partitions_muse.csv`) é idêntica à da imagem que já
está na placa: NVS em `0x11000` (onde moram token, Wi-Fi e pareamento),
`otadata` em `0x1d000` e o app atual em `ota_0`, offset `0x20000`, com 4 MB
de espaço (esta imagem usa 0x251000, 42% livres). Gravando **só** o app em
`0x20000`, nada do pareamento é tocado: ao reiniciar, a placa volta online
como `MuseGadget-783620`, sem setup de novo. Não grave imagem mesclada a
partir do offset 0 — ela sobrescreveria a região da NVS e apagaria o
pareamento.

## 1. Gravar (Windows, na pasta do arquivo baixado)

Troque `COMx` pela porta da placa:

```
python -m esptool --chip esp32s3 -p COMx -b 460800 --before default-reset --after hard-reset write-flash --flash-mode dio --flash-size keep --flash-freq 80m 0x20000 muse-gadget-fnk0104b-voz-sem-token-2026-12-31.bin
```

Se a conexão falhar, segure BOOT, toque RESET, solte BOOT e repita.
Ao reiniciar, a tela deve voltar ao bonequinho, já pareada — sem pedir
setup nem token. Se pedir setup, pare e avise a Amora antes de refazer
qualquer coisa.

## 2. Testar a voz

Com a voz ao vivo, o comportamento do botão BOOT muda:

- **Toque rápido no BOOT** (apertar e soltar): começa uma chamada de voz ao
  vivo. Fale em português, sem segurar o botão; a Amora responde **falando**
  pelo alto-falante. É conversa por turnos: enquanto ela fala, o microfone
  fica fechado (sem cancelamento de eco nesta placa), então espere ela
  terminar para falar de novo.
- **Apertar o BOOT de novo**: encerra a chamada.
- A chamada também termina sozinha após 45 segundos de silêncio ou 15
  minutos, e ela não diz "alô" ao atender — comece falando.
- **Segurar o BOOT** continua sendo o aperta-e-fala de antes: grava nota de
  voz e a resposta vem em texto na tela, sem som.

Prova que passa: toque rápido, pergunta curta em português, e a resposta
sai falada no alto-falante da placa.

## 3. Se der problema — voltar à versão sem voz

Arquivo de volta (só o app da versão anterior, também sem token):
`muse-gadget-fnk0104b-sem-voz-app-2026-12-31.bin` (2.363.392 bytes,
SHA-256 `af6a62b4dcf818f20712c2d3c8119449facf9a4e6d9832195fee25fa1a05fb07`).
Mesmo comando do passo 1, trocando o nome do arquivo. O pareamento também
é preservado na volta.

## Ressalvas do modo experimental

- É o modo "Live voice calls" experimental do SDK (`esp32/README.md`):
  oferecido em placas com interface completa e PSRAM, como esta.
- A VM do Muse precisa aceitar chamadas de voz vindas do gadget; se a
  chamada for recusada ou cair, anote a mensagem da tela e o horário.
- Sem eco cancelado: não dá para interromper a Amora falando por cima.
- Wake word continua desligada; nada ouve sem você apertar o BOOT.
