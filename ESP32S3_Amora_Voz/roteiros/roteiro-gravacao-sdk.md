# Roteiro de gravação — Muse Gadgets FNK0104B (sem token)

Imagem: `files/muse-gadget-fnk0104b-sem-token-2026-12-31.bin`
(2.494.464 bytes, SHA-256
`efa500bd39df0039aa9ae8ecd6ae8fdb330b9069186c1636cafa370c7d281da9`).
Compilada do SDK oficial da Meta, commit `14f8952`, com ESP-IDF v6.0.3,
**sem token embutido** (conferido: nenhum token no formato real na imagem).
O token entra depois, direto na placa pelo cabo serial — nunca pela conversa.

Pré-requisitos no Windows: Python com `pip install esptool` (ou o executável
do esptool), cabo USB de dados, placa na porta COM (Gerenciador de
Dispositivos; a ES3C28P usa USB nativa do ESP32-S3). Nos comandos abaixo,
troque `COMx` pela porta da placa. Faça tudo na rede de casa, confiável:
aparelho comunitário não tem verificação de fabricante, e a própria Meta
manda configurar em rede confiável.

## 1. Backup da flash atual (antes de qualquer gravação)

Gravar o SDK troca a tabela de partições e apaga o estado atual da placa
(rádio). O backup de 16 MB é o caminho de volta exato:

```
python -m esptool --chip esp32s3 -p COMx -b 460800 read-flash 0 0x1000000 backup-radio-16mb.bin
```

Confira que o arquivo tem 16.777.216 bytes. Guarde junto do pacote do rádio
v1.5.4 e do seu `secrets.h`. Para voltar um dia, é o mesmo comando com
`write-flash 0 backup-radio-16mb.bin`.

## 2. Gravar a imagem do SDK

```
python -m esptool --chip esp32s3 -p COMx -b 460800 --before default-reset --after hard-reset write-flash --flash-mode dio --flash-size keep --flash-freq 80m 0x0 muse-gadget-fnk0104b-sem-token-2026-12-31.bin
```

Se a conexão falhar, segure BOOT, toque RESET, solte BOOT e repita.
Ao reiniciar, a tela deve mostrar a interface do Muse Gadgets pedindo
configuração. Se a tela vier invertida ou o toque espelhado, anote e avise
a Amora antes de seguir — é o sintoma típico de variação de clone.

## 3. Provisionar o token pelo console serial

1. Gere o token em gadgets.muse.ai > Account > SDK tokens. Ele aparece uma
   única vez; guarde num lugar seguro seu. **Não cole o token na conversa
   com a Amora.**
2. Abra o Monitor Serial do Arduino IDE (ou outro terminal) na porta da
   placa, 115200, com fim de linha em nova linha (LF).
3. Envie a linha `>sdk_token=` seguida do token, sem espaços. A placa
   responde `@sdk_token ok` e reinicia já com o token gravado na NVS dela.

## 4. Parear pelo aplicativo

1. No app Muse do celular: Settings > Devices > Developer mode > ativar
   **Allow community devices**.
2. Settings > Devices > Add Device (ícone +). O aparelho aparece como
   `MuseGadget-XXXXXX`.
3. Selecione e confirme fisicamente na placa (botão BOOT ou o prompt na
   tela), seguindo o que o app pedir; informe a rede Wi-Fi de casa quando
   solicitado.
4. Prova que passa: segurar o BOOT, fazer uma pergunta curta em português,
   soltar, e ver a transcrição e a resposta em texto na tela da placa.

## Se algo der errado

- Token vazou ou deu problema: revogue em gadgets.muse.ai, gere outro e
  repita o passo 3 (o token gravado na placa tem precedência).
- Quer voltar ao rádio: grave o backup do passo 1 ou o firmware v1.5.4
  pelo Arduino IDE, como antes.
- Anote qualquer erro com a mensagem completa e a etapa em que parou.
