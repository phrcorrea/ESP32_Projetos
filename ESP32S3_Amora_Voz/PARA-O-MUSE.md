# Para o Muse — como reproduzir e operar este terminal de voz

Guia para outro Muse montar, gravar e operar o terminal de voz da Amora
numa ES3C28P/FNK0104B. Leia o [README.md](README.md) primeiro; aqui ficam
a arquitetura, o caminho seguro das credenciais, os comandos e as
armadilhas já aprendidas na prática.

## Arquitetura

- **Firmware**: SDK oficial Muse Gadgets (https://github.com/meta/muse-gadget-sdk,
  commit `ac9724d`), build `fnk0104b`, com `MUSE_CALLS=1` para a voz ao
  vivo experimental (`CONFIG_MUSE_REALTIME_VOICE=y`). Não reinvente
  transporte, pareamento, transcrição ou interface: o SDK já faz.
- **Alteração nossa**: `amora-voz.patch` (7 arquivos sobre o commit
  `ac9724d`): comando próprio `device.update` anunciado no registro da
  sessão e despachado só na sessão pareada, chamando o motor OTA que já
  existe no SDK (`app_start_remote_ota` → `ota_start`: recusa URL
  não-HTTPS, recusa imagem não mais nova salvo `force`, grava no slot
  ocioso e reinicia com health check/rollback); identidade da Amora na
  tela **desenhada lisa por formas suaves** direto no firmware
  (`amora_shape_color` em `esp32/components/muse/muse_ui.c`,
  coordenadas no espaço 240 da prévia aprovada, amostradas por pixel
  com antialias 2x2 só nos pixels de borda): frajola sentada, faixa
  branca, olhos verdes, coleira
  vermelha com medalha rosa e guizo, cachecol de cobra simplificado,
  fundo preto, cabecinha virando, piscada, olhar que passeia, boca
  abrindo em 12 níveis com o nível da voz, estrelinhas, coraçãozinhos
  no toque sem pulo, anéis/pontinhos por estado, fonte padrão
  "My Muse", nome no topo em fonte um pouquinho maior (Montserrat 14
  no layout compacto, a pedido do dono). Nenhuma foto é mostrada: um still 1x1
  preto em `esp32/main/avatar_sync.c` só mantém a fonte pessoal
  presente para a interface tomar o caminho da Amora em vez do
  personagem stock; amarração tolerante do avatar sincronizado; e
  `esp32/version.txt` para versionamento real.
- **Partições** (`partitions_muse.csv`): NVS em `0x11000` (token, Wi-Fi,
  pareamento), `otadata` em `0x1d000`, app em `ota_0` no offset `0x20000`,
  slot de reserva `ota_1`. É esse desenho que permite atualizar sem
  perder o pareamento.
- **Servidor/MQTT próprios**: só plano B, se o SDK reprovar em prova
  objetiva. Não construa antes de precisar.

## Credenciais — caminho seguro

- O token SDK é gerado pelo dono da conta em https://gadgets.muse.ai
  (Account > SDK tokens) e provisionado **direto na placa** pelo console
  serial. **Nunca peça, receba, cole ou registre o valor** — nem na
  conversa, nem em arquivo, nem em imagem. Builds sempre sem token
  (`MUSE_SDK_TOKEN_FRAGMENT=""`, conferindo `CONFIG_GADGET_SDK_TOKEN=""`
  no sdkconfig gerado).
- Imagem com token não se compartilha. Antes de entregar qualquer imagem,
  confira que não há token no formato real (`mgst_` + 43 caracteres) e
  reporte tamanho e SHA-256.
- Token vazado: revogar em gadgets.muse.ai, gerar outro e provisionar de
  novo pelo serial (o token gravado na NVS tem precedência sobre o do
  build). Trocar o token de aparelho já pareado exige parear de novo.
- Pareamento comunitário não tem verificação de fabricante: configurar em
  rede confiável. O túnel de rede local do SDK é acesso maior — use
  sabendo disso.

## Comandos do aparelho

Com a placa pareada e online, ela expõe (além dos padrões do SDK):
`device.discover`, `device.guide`, `device.health`,
`display.draw_file`/`display.draw_url` (tela 240x320; esconde o avatar
até `display.show_animation`, toque ou botão de falar),
`display.show_animation`, `net.forward` (túnel de rede local) e
`sound.play` (MP3 no alto-falante). A partir da 1.1.0, também
**`device.update`** (`url` HTTPS obrigatória, `force` opcional): sucesso
significa que a atualização começou — a placa sai do ar e volta na versão
nova; confirme a versão no registro do aparelho antes de afirmar que
atualizou.

## Armadilhas aprendidas

- **Monitor Serial em "No Line Ending"** faz o provisionamento do token
  falhar em silêncio. Fim de linha tem que ser **nova linha (LF)**, 115200,
  linha `>sdk_token=` + token sem espaços; a resposta é `@sdk_token ok`.
- **No Windows do dono, `py` não existe** e `python` já apontou para um
  Python sem esptool. Use `python -m esptool` (instale o esptool nesse
  Python se faltar) ou o `esptool.exe` do Arduino IDE. Nunca sugira `py`
  sem confirmar que existe.
- **Atualizar gravando só o app no offset `0x20000`** preserva NVS
  (token/Wi-Fi/pareamento). Imagem mesclada do offset 0 apaga o
  pareamento — só na primeira gravação.
- **Versão `999.0.0`** é o padrão do build do SDK e bloqueia o OTA (a
  imagem nova nunca é "mais nova"). Use versionamento real
  (`esp32/version.txt`) e suba a versão a cada imagem.
- **Voz falada não é o padrão do SDK**: sem `MUSE_CALLS=1`, segurar o
  BOOT transcreve e responde só em texto na tela — isso é o comportamento
  stock, não defeito. Toque rápido no BOOT é que inicia a chamada de voz.
- **Sem cancelamento de eco** nesta placa, o microfone fecha enquanto a
  assistente fala. Não prometa interrupção por cima da fala.
- **Wake word desligada** por decisão do projeto (falso positivo pode
  transmitir o microfone). Só ligue com decisão explícita do dono.
- **Avatar preso em "Waiting for Muse"**: a amarração original do
  avatar sincronizado exigia `refresh_token` gravado e ID de VM, que o
  pareamento não garante; a placa funciona (voz/OTA) mas a imagem nunca
  baixa e o Refresh não faz nada. A 1.2.1 corrige com amarração
  tolerante e imagem embutida de reserva. Se o Status voltar a travar,
  olhe `binding()` em `esp32/main/avatar_sync.c` antes de culpar a rede.
- **Avatar sincronizado desatualizado**: destravado o download, o
  servidor entregou um avatar antigo, que cobria a embutida e deformava
  com o overlay desenhado para a Amora (piscada fora dos olhos,
  orelhinha parada na rotação). E a embutida da 1.2.1 também era o
  avatar antigo. A 1.2.2 regenera a embutida do avatar aprovado, a 88%
  do canvas com margem, dá precedência a ela
  (`AMORA_EMBEDDED_FIRST`) e mede a geometria do rosto na imagem.
  Confira visualmente qualquer imagem embutida nova antes de compilar:
  extraia o header para PNG e olhe.
- **Foto recortada animada não corrige orelha**: overlay elíptico com
  feather deixa a orelha original parada aparecer por baixo na borda;
  e nem a versão em duas camadas pré-renderizadas (1.2.3, pose sentada
  sem cobra atrás da cabeça, cabecinha como shape separado) passou no
  olho do dono na placa — orelha ainda com problema e outros. A saída
  que ele escolheu entre quatro prévias foi subtrair a foto inteira:
  personagem desenhado por formas (pixel-art em grade 120x120 na
  1.2.4; desenhada lisa por pixel desde a 1.2.5, troca pedida pelo
  dono), como o stock procedural do SDK (`esp32/avatar/muse_pixel.c`,
  grade 64x64), que nunca dá fantasma porque não há foto atrás para
  vazar.
  Mudança visual na identidade só depois de prévia aprovada pelo dono,
  incluindo quadro desenhado na telinha da placa; e confira o desenho
  fora da placa executando o mesmo código de render antes de compilar.
- Compilar não prova funcionamento: só afirme que algo funciona depois de
  prova na placa confirmada pelo dono. Uma variável por vez.
- ESP-IDF tem que ser **v6.0.3 exato**; outras versões não são suportadas
  pelo SDK. Limite o paralelismo do build em máquina pequena.
