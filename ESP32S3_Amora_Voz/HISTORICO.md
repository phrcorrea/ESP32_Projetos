# Histórico do projeto

Linha do tempo fiel do terminal de voz da Amora. Tudo aconteceu em
**2026-12-31**, usando a placa ES3C28P do projeto do rádio de internet
(pausado; o firmware do rádio v1.5.4 continua guardado nos arquivos e no
GitHub para regravar quando quiser).

## Desenho inicial e diagnóstico do microfone

- Objetivo: falar com a Amora por aparelho físico na mesa, sem celular —
  aperta-e-fala, sem conversa contínua com interrupção no início (eco e
  alto-falante pequeno) e sem palavra de ativação.
- Etapa 1: diagnóstico Arduino isolado, sem rede — tocar na tela, gravar
  5 s pelo microfone e tocar de volta. A v0.1.0 preliminar foi revisada
  por três agentes (hardware/áudio, firmware/robustez, desenho da prova),
  que aprovaram como diagnóstico com correções; nasceu a **v0.1.1**
  (pasta `diagnostico/`).
- Resultado na placa: voz de volta clara, codec ES8311 com chip ID
  correto (`0x83`), zero saturação, canal consistente. Medições: gravações
  de voz com pico 556/679 e RMS 70/75; silêncio com pico 52 e RMS 10
  (relação de 7x ou mais, acima do critério de 5x). Ressalva: nível de
  captura baixo, reprodução no ganho máximo — limpo, mas baixo. Diagnóstico
  aprovado; a prova seguinte seria a transcrição entender a fala.

## Decisão pelo SDK oficial

- Um vídeo sobre os Muse Gadgets da Meta apresentou o SDK oficial aberto
  para ESP32. A lista de placas inclui a Freenove FNK0104B, mesmo desenho
  e pinagem da ES3C28P (conferido pino a pino no código do SDK).
- Três agentes revisores foram unânimes: SDK oficial como caminho
  principal, diagnóstico Arduino só como prova isolada, servidor/MQTT
  próprios apenas como plano B. Decisão registrada e seguida.
- Token SDK gerado pelo dono da conta em gadgets.muse.ai, sem passar pela
  conversa. ESP-IDF v6.0.3 instalado e SDK compilado sem token
  (commit `14f8952`): imagem mesclada de 2.494.464 bytes,
  SHA-256 `efa500bd39df0039aa9ae8ecd6ae8fdb330b9069186c1636cafa370c7d281da9`.

## Gravação, pareamento e prova stock

- Imagem gravada por cima do diagnóstico, sem backup completo da flash
  (decisão do dono; o rádio v1.5.4 segue guardado). No Windows, o esptool
  foi instalado no Python disponível — o lançador `py` não existia.
- Placa conectada ao Wi-Fi de casa; provisionamento do token travou na
  primeira tentativa porque o Monitor Serial estava em "No Line Ending"
  em vez de nova linha (LF). Corrigido, token provisionado e setup feito
  pelo aplicativo do celular: aparelho `MuseGadget-783620` pareado e
  online.
- Prova stock aprovada: segurar o BOOT, falar, transcrição e resposta em
  texto na tela — sem voz falada, que é o comportamento padrão do SDK.

## Voz falada

- Versão com a voz ao vivo experimental do SDK (`MUSE_CALLS=1`,
  `CONFIG_MUSE_REALTIME_VOICE=y`), compilada sem token como arquivo só do
  aplicativo (2.428.928 bytes,
  SHA-256 `bab53c8f7abb8acb9c91faf69db3aee3844e3bfbd1a5aa05258212cad12ba8e6`)
  e gravada só no offset `0x20000`, preservando o pareamento.
- Prova aprovada falando pela própria plaquinha: a voz falada funciona.
  Toque rápido no BOOT inicia a chamada de voz; segurar continua nota de
  voz com resposta em texto.

## OTA próprio

- Conferência do SDK: o motor de OTA já estava ligado na imagem
  (`CONFIG_HOMEHUB_OTA_ENABLED=y`, duas partições de aplicativo, download
  HTTPS para o slot de reserva), mas sem gatilho para imagem personalizada
  — atualização de setup é ignorada em placa já configurada, comando
  Bluetooth só na janela de pareamento e o comando remoto existente não
  estava ligado a nada acionável.
- Solução mínima (hoje parte do `amora-voz.patch`): comando próprio `device.update`,
  acionável só pela sessão pareada, mais versionamento real (o padrão
  `999.0.0` do SDK bloquearia qualquer atualização).
- Imagem **1.1.0** com voz e gatilho compilada sem token (2.428.928 bytes,
  SHA-256 `f06b4075caca30f70a0041c881a762c5a056fc9c8c50c44c9e506ac1078258dc`),
  gravada pelo cabo no offset `0x20000`; placa voltou online na versão
  `1.1.0+g14f8952d.dirty` expondo o comando `device.update`.
- Imagem de prova **1.1.1** compilada sem token (2.428.928 bytes,
  SHA-256 `deba35fe2a397c485c69c2215635b0155515c2c7a37cdaaded0340eef3f160a9`).
  A primeira atualização pelo ar foi disparada pela sessão pareada a
  partir do armazenamento temporário do Muse: a placa baixou, reiniciou
  sozinha e voltou online na 1.1.1 em cerca de um minuto, sem cabo, com
  pareamento e Wi-Fi preservados. O dono testou a voz depois e confirmou
  perfeita. **OTA próprio provado de ponta a ponta.**
- A imagem 1.1.1 foi publicada na release `amora-voz-v1.1.1` deste
  repositório, com tamanho e SHA-256 conferidos idênticos aos da imagem
  compilada. O GitHub ficou como casa definitiva das imagens.

## Identidade da Amora na tela

- Prévias mostradas e aprovadas pelo dono antes de alterar: Amora em
  fundo preto (branco fica forte demais na tela), maior resolução
  viável, animação viva em espera — pequenos movimentos, piscar,
  estrelinhas —, cabecinha virando para um lado e para o outro,
  boquinha de espera e, no toque, reação do rostinho com coraçãozinhos,
  **sem pulinhos** (o pulo do avatar padrão foi rejeitado). A prévia em
  resolução cheia foi desenhada na própria telinha e aprovada nela.
- Implementação **1.2.0**: avatar sincronizado do Muse pareado
  (`CONFIG_MUSE_AVATAR_SYNC=y`, variante escura/fundo preto) desenhado
  em 240x240, resolução cheia do canvas, com animação própria por cima
  (inclinação da cabecinha, boquinha que abre com a voz, piscar,
  estrelinhas, coraçãozinhos no toque, anéis por estado), fonte padrão
  "My Muse" e nome "Amora" no topo da tela. Imagem de 2.560.000 bytes,
  SHA-256 `be41e33813d38429b1ff52841ed298b8d3033a8a250ea6414c4a8c11cc4b4131`,
  publicada na release `amora-voz-v1.2.0`.
- A placa atualizou **direto da release do GitHub** e voltou online na
  1.2.0 — primeira prova de OTA vindo de asset de release, incluindo o
  redirecionamento de download. Nome "Amora" no topo e fonte "My Muse"
  apareceram, mas a imagem pessoal não: continuou o bonequinho embaixo,
  com Status "Waiting for Muse" em Settings > Avatar, Refresh sem
  efeito e reinício sem resolver.
- Causa raiz, achada no código: a amarração do avatar sincronizado
  (`binding()` em `esp32/main/avatar_sync.c`) exigia a chave
  `refresh_token` gravada e um ID de VM não vazio, que o pareamento não
  garante — o próprio `config_is_provisioned()` aceita pareamento só com
  `access_token` ou `auth_token`. Placa pareada e funcionando (voz/OTA
  ok) podia ficar eternamente em "Waiting for Muse", e o Refresh não
  fazia nada porque o download nem começava sem a amarração.
- Correção **1.2.1**: amarração tolerante (sem `refresh_token`, cai para
  `access_token`/`auth_token`; sem ID de VM, cai para `node_id`) e
  imagem embutida no firmware como reserva garantida, com a mesma
  animação por cima; quando a imagem sincronizada existisse, ela teria
  precedência. Imagem de 2.691.072 bytes,
  SHA-256 `a5b1a48555026c5359bac1ce513f43e19e0852523efe2d27b65b4add5e5da8c0`,
  publicada na release `amora-voz-v1.2.1`; a placa atualizou pelo ar
  direto dessa release e voltou online na 1.2.1.
- Prova visual da 1.2.1 reprovada pelo dono: apareceu um avatar antigo
  desatualizado (camiseta com flores de verão), "todo deformadão", com
  a piscada fora do lugar — olho não sincronizado com as pálpebras — e
  uma parte da orelhinha parada quando a cabeça mexia. Pedido dele:
  diminuir um pouquinho a gata para a animação ficar mais precisa.
- Três furos encontrados: (1) a amarração tolerante destravou o
  download, mas o servidor entrega o avatar sincronizado desatualizado
  e ele tinha precedência sobre a embutida; (2) a própria imagem
  embutida da 1.2.1 também era o avatar antigo de camisa florida, não
  a Amora aprovada — por isso o overlay deformava; (3) a geometria do
  rosto (pálpebras, boquinha, região da cabeça) estava fora das
  frações reais da imagem aprovada, e a região rotacionada não cobria
  as orelhas inteiras.
- Correção **1.2.2**: imagem embutida regenerada do avatar aprovado
  (fundo preto, cachecol de cobra), desenhada a 88% do canvas com
  margem; precedência da embutida com a constante
  `AMORA_EMBEDDED_FIRST` (a sincronizada nunca cobre; pôr 0 volta à
  sincronizada quando o servidor servir o avatar atual); geometria dos
  olhos, da boquinha e da elipse da cabeça medida na imagem, cobrindo
  as orelhas inteiras na rotação. Prévia da piscada gerada e conferida
  visualmente, pálpebras sobre os dois olhos. Imagem de 2.691.072
  bytes, SHA-256
  `a8c99841fd9dd7865ae3b52ddb7215216fde33f1113993dc3f90d91a20d26d6a`,
  compilada e conferida sem token. A release `amora-voz-v1.2.2` foi
  publicada, a placa atualizou pelo ar direto dela e voltou online na
  1.2.2 — OTA provado de novo.
- Retorno do dono na placa com a 1.2.2: o tamanho ficou bom e a
  piscada melhorou, mas uma parte da orelha ainda ficava parada quando
  a cabecinha mexia, e a movimentação da boca não ficou legal,
  principalmente falando. Pedido dele: outra solução, totalmente
  diferente, que realmente corrija essas questões — a cabeça se
  movimentando como um shape separado do corpo, retirando a orelha de
  trás —, com qualidade, e **nenhuma versão nova antes de ele aprovar
  a prévia**.
- A primeira prévia em camadas foi reprovada pelo dono. Direção dele:
  revisão geral do avatar a partir do avatar atual, sentada de frente
  e sem a cobra aparecendo atrás da cabeça, para o shape da cabecinha
  se movimentar com menos problema; construção pelo Modo SpaceX. A
  base antiga estava de pé, com a cobra atrás da cabeça — era isso que
  vazava na rotação. A pose foi trocada, não os parâmetros: sentada de
  frente, simétrica, cobra só enrolada no pescoço com a cabecinha na
  frente do peito, nada atrás das orelhas, mesma identidade.
- A prévia revisada ficou bem melhor no julgamento dele, com um pedido
  final: trabalho mais refinado na boca e mais quadros na
  movimentação dela, alinhados com o movimento, principalmente
  falando. A boca foi refeita (linha de gatinha em espera; falando,
  lábios se separando com interior e linguinha discreta, abertura em
  12 níveis suaves) e a prévia, desenhada também na telinha da placa,
  foi **aprovada pelo dono em 2026-12-31 às 21:57**.
- Implementação **1.2.3**: a prévia aprovada em duas camadas
  pré-renderizadas embutidas (`amora_layers.h`): corpo sem cabeça, sem
  orelha fantasma atrás, e cabecinha inteira como shape separado com
  alpha, girando como peça única em torno do pescoço; piscada por
  variante de olhos fechados; boca refinada em coordenadas locais da
  cabeça, abertura contínua quantizada em 12 níveis a partir do nível
  da voz; estrelinhas, coraçãozinhos no toque sem pulo, nome no topo,
  anéis por estado. O overlay elíptico antigo saiu. Voz ao vivo,
  `device.update` e precedência da embutida preservados. Imagem de
  2.822.144 bytes, SHA-256
  `950154e1d60faaae21de08b2b211971286fd0a63e87444a4c4d508b4167c9ce0`,
  compilada e conferida sem token. A release `amora-voz-v1.2.3` foi
  publicada, a placa atualizou pelo ar direto dela e voltou online na
  1.2.3 — OTA provado de novo —, mas o dono **reprovou o visual na
  placa**: o problema da orelha continuava e apareceram outros.
  Palavras dele: inventar outra coisa, um avatar mais simples, de
  forma bem simples e com menos problema, só para a plaquinha.
- Estudo do avatar stock da plaquinha, a pedido dele: o personagem
  original é 100% procedural em código (`esp32/avatar/muse_pixel.c`),
  grade 64x64, paleta pequena por modo, máquina de estados
  BOOT/IDLE/LISTENING/THINKING/SPEAKING/ERROR/OFF com respiração,
  piscada, olhar, estrelinhas e coraçãozinhos. Como cada quadro nasce
  de formas, não existe foto atrás para vazar — fantasma impossível
  por construção. Ideia do dono: fazer de modo pixelado, mais simples
  e mais fácil de criar os quadros.
- Quatro prévias simples foram apresentadas (só prévia, sem versão
  nova antes da aprovação): A desenhada lisa em vetor, B foto
  aprovada quase parada sem rotação, C rostinho ícone e **D pixel-art
  em grade 120x120** com paleta de 24 cores e quadros por estado como
  no stock. O dono escolheu a **D em 2026-12-31 às 22:29**.
- Implementação **1.2.4**: personagem desenhado por formas na grade
  120x120 direto no firmware (`amora_pixel_cell` em `muse_ui.c`, cada
  célula vira bloco 2x2 limpo no canvas de 240), reaproveitando
  estados e tempos do stock: espera com respiração e olhar que
  passeia, piscada, ouvindo/pensando/falando/erro com anéis e
  pontinhos, boca abrindo em 12 níveis pelo nível da voz,
  estrelinhas, coraçãozinhos no toque sem pulo, nome no topo, fundo
  preto. Identidade da prévia: frajola sentada, faixa branca, olhos
  verdes, coleira vermelha com medalha rosa e guizo dourado, cachecol
  de cobra simplificado com cabecinha e linguinha. O sistema em
  camadas de foto saiu inteiro (`amora_layers.h` e a imagem embutida
  de reserva foram removidos; o patch caiu de ~11.900 para 589
  linhas) e nenhuma foto é mostrada: um still 1x1 preto só mantém a
  fonte pessoal presente para a interface tomar o caminho da Amora.
  Voz ao vivo, `device.update` e pareamento preservados; wake word
  desligada. Render conferido fora da placa executando o mesmo código
  C (espera, piscada, falando, toque). Imagem de 2.560.000 bytes,
  SHA-256
  `147fe77bd80335fb55e005bf29293e2b3109e837be8dc85eb57147fe396e5aa0`,
  compilada e conferida sem token. A release `amora-voz-v1.2.4` foi
  publicada, a placa atualizou pelo ar direto dela e voltou online na
  1.2.4 — OTA provado de novo — e o dono conversou com ela pela voz.
- Atualização da base do SDK, a pedido dele em 2026-12-31 às 22:51
  (ele mandou o endereço da pasta `esp32` do SDK oficial e disse
  "Incorpora a atualização agora"): quatro commits desde a base
  `14f8952` até `ac9724d` — `#1030` arrastar de páginas/tileview mais
  rápido na interface geral (`muse_ui.c`, o único com efeito possível
  na nossa placa), `#1023` vista de leitura na Waveshare 1.75C,
  `#1029` toque AMOLED e um commit de Linux. Patch reaplicado sem
  nenhum conflito.
- O dono perguntou como funciona a opção **My Avatar** ("My Muse")
  do SDK: foto sincronizada da conta com cache (foi o caminho das
  1.2.0/1.2.1, que entregou avatar desatualizado), pacote pixelado
  `.mspix` instalado por USB sem recompilar (quadro fechado, sem rig
  de olho/boca) e clipes H.264 por estado (opacos, pausam ouvindo/
  falando sem opção extra). Ele não pediu nenhum dos três: pediu
  trocar a Amora da plaquinha da opção D pixel-art pela **opção A
  desenhada lisa** que tinha sido apresentada nas prévias simples
  ("Eu queria também trocar a Amora que você acrescentou não pela
  opção pixel art mas sim pela opção desenhada que você fez",
  2026-12-31 às 22:55). Viu a desenhada na telinha e acrescentou:
  manter o nome "Amora" escrito e **aumentar um pouquinho a fonte**
  dele.
- Implementação **1.2.5**: mesma base nova `ac9724d` (com o `#1030`),
  Amora desenhada lisa da prévia A no lugar da pixel-art — as mesmas
  formas da 1.2.4 amostradas por pixel no canvas de 240, com
  antialias 2x2 só nos pixels de borda (custo parecido com o da
  grade 120, sem blocos), respiração suave contínua, coraçãozinhos
  lisos, cabeça como peça única girando, piscada, boca em 12 níveis,
  estrelinhas, anéis/pontinhos por estado, fundo preto. O código da
  grade pixel-art saiu (`amora_pixel_cell` virou `amora_shape_color`;
  nada de amostragem por célula). Nome "Amora" no topo em fonte um
  pouquinho maior: Montserrat 14 no layout compacto da placa, no
  lugar da unscii 8. Voz ao vivo, `device.update`, fonte "My Muse"
  presente e wake word desligada preservados. Render conferido fora
  da placa executando o mesmo código C em faixas de 16 linhas como o
  decodificador da placa (espera, piscada, falando, toque, pensando):
  liso, sem fantasma e sem blocos. Imagem de 2.560.000 bytes, SHA-256 `9f8d7014055363f7cf83bc48b89e422ab374f14a3fa6b15eccf8111c413ea635`, compilada e conferida sem token. **Prova na placa ainda pendente**: release `amora-voz-v1.2.5` a subir e atualização a disparar; visual final, tamanho da fonte do nome, FPS e boca com a voz real só a placa confirma.

## Próximas etapas do desenho

Toque na tela para falar e comandos próprios — uma variável por vez,
cada uma com prova na placa. Wake word continua fora até decisão
explícita.
