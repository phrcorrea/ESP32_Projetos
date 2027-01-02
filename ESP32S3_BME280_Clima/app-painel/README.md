# Painel do Clima ESP32 — código do Espaço (v1.8.4)

Código-fonte do painel web (Espaço no Muse) que acompanha a
estação ESP32-S3 + BME280 + LDR + MPU-6050 descrita no `../README.md`.

## O que faz

- Lê `esp32-clima/state` e `esp32-clima/availability` no MQTTY
  (https://mqtty.com) pelo servidor do painel; a credencial fica
  só no servidor, nunca em código nem exibida.
- Mostra temperatura, umidade, pressão e iluminação atuais
  (uma casa decimal; iluminação com selo "sem calibração"
  enquanto `light_calibrated` for falso).
- Histórico gravado em segundo plano: 1 amostra/minuto por
  30 dias e agregados por hora por 3 anos. Gráfico de linha
  limpa, janelas 1 h/12 h/24 h/7 dias, resoluções
  1/5/15 min e 1 h, arrastar para navegar, cursor com
  mínima/média/máxima do dia, extremos com horário, tendência
  da pressão, série de iluminação 0–100% e exportação CSV.
  Buraco no histórico é placa offline — sem interpolação.
- Comanda a estação (só dono/agente, sem retained, confirmação
  pelo estado republicado): modo noturno
  automático/ligado/desligado (botões Automático/Ligado/Desligado
  no cartão **Modo noturno**, ação `setNightMode`), calibração
  do LDR (escuro/claro/apagar) e atualização OTA
  (`updateFirmware` com URL HTTPS + SHA-256 + versão esperada,
  allowlist de hosts). O display liga/desliga só por voz/ação
  (`setDisplay`), sem botões no painel.
- Backup do histórico: ação `exportHistoryPage` (só dono/agente,
  somente leitura) exporta o histórico completo de forma
  paginada — `meta`, camada de minuto e camada horária, campos
  crus como gravados e lista branca estrita, sem credencial nem
  segredo. Uma rotina semanal grava o backup fora do banco do
  painel (NDJSON + manifesto com SHA-256). Os pontos brutos de
  calibração do LDR vivem só na NVS da placa e não são
  exportados; o manifesto registra isso.
- Aba **Movimento** (MPU-6050, só dono): aceleração e
  giroscópio x/y/z ao vivo, inclinação, estado/evento de
  movimento, contadores de mexida/queda/dois toques,
  temperatura interna do chip do MPU (rotulada como tal) e
  botão **Recalibrar baseline** (ação `calibrateMotion`,
  confirmação honesta pelos contadores da placa).
- Saúde da placa recolhível: firmware, `health`, estado do OTA,
  fonte dos segredos, heap, RSSI, reconexões e erros.
- Frescor honesto: `received_at`/`measured_at` é o instante da
  medição (reler o estado retido não renova a idade);
  `reading_age_s`/`stale` no status, selo âmbar "Online · leitura
  velha" e banner visível quando a placa consta online mas não
  publica leitura nova.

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

## Estrutura

```text
client/src/    interface React (App.tsx, api.ts, theme.css)
server/src/    ações do servidor (actions.ts, privileged.ts, schema.ts)
drizzle/       migrações do banco do painel (histórico, iluminação)
space.json     metadados do Espaço
```

O banco (`app.db`) e a credencial salva **não** vão para o
repositório. Para reproduzir, crie o Espaço no Muse com este
código e configure a credencial do MQTTY na configuração viva
do painel, pelo caminho seguro — nunca pela conversa.
