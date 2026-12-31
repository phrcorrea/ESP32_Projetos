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
- Solução mínima (`ota-amora.patch`): comando próprio `device.update`,
  acionável só pela sessão pareada, mais versionamento real (o padrão
  `999.0.0` do SDK bloquearia qualquer atualização).
- Imagem **1.1.0** com voz e gatilho compilada sem token (2.428.928 bytes,
  SHA-256 `f06b4075caca30f70a0041c881a762c5a056fc9c8c50c44c9e506ac1078258dc`),
  gravada pelo cabo no offset `0x20000`; placa voltou online na versão
  `1.1.0+g14f8952d.dirty` expondo o comando `device.update`.
- **Pendente**: imagem de prova 1.1.1 publicada numa release deste
  repositório e a primeira atualização pelo ar, com a placa voltando na
  versão nova sem cabo. Até essa prova, o OTA está preparado, não provado.

## Próximas etapas do desenho

Identidade da Amora na tela (avatar/nome), toque na tela para falar e
comandos próprios — uma variável por vez, cada uma com prova na placa.
Wake word continua fora até decisão explícita.
