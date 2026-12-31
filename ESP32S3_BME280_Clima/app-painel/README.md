# Painel do Clima ESP32

Painel web (React + TypeScript no cliente, ações TypeScript no servidor,
SQLite via Drizzle) que acompanha uma estação meteorológica caseira:
uma placa ESP32-S3 com sensor BME280 (temperatura, umidade, pressão) e
display OLED SSD1306, publicando via MQTT com TLS num broker hospedado
(MQTTY, `broker.mqtty.com`).

## Como funciona

- A placa publica JSON retido em `esp32-clima/state` a cada 10 s e
  `online`/`offline` retido em `esp32-clima/availability` (Last Will).
- O backend do painel assina esses tópicos com uma credencial MQTT que o
  dono cola uma vez na tela; ela fica salva só no banco do servidor
  (tabela `live_config`), nunca é devolvida ao navegador e **não está
  neste pacote** — o banco de dados não foi incluído.
- Histórico em duas camadas, gravado em segundo plano 1x/min:
  amostras minuto a minuto por 30 dias e agregados horários
  (média/mínima/máxima) por 3 anos. Buraco (placa offline) é buraco:
  nada é interpolado.
- Gráfico com janelas de 1h/12h/24h/7 dias, resoluções de
  1/5/15 min e 1 hora, arrastar para navegar no passado, cursor com o
  instante e mínima/média/máxima do dia, extremos do período,
  tendência da pressão em 3 h e exportação CSV da janela.
- Único comando enviado à placa: `display=on`/`display=off` em
  `esp32-clima/cmd` (nunca retido), com confirmação pelo estado
  republicado (`display_on` no JSON). Botão no painel e ação declarada
  para o agente comandar por voz.
- Exibição sempre com uma casa decimal (precisão real do BME280:
  ±0,5 °C, ±3 %UR, ±1,0 hPa); o banco guarda o valor bruto.

## Arquivos

- `client/src/App.tsx` — toda a interface (gráfico SVG próprio).
- `client/src/api.ts`, `main.tsx`, `theme.css` — cliente e tema.
- `server/src/actions.ts` — ações do painel: leitura ao vivo com
  leitor único (lease + pacing + backoff), histórico, comando do display.
- `server/src/privileged.ts` — cliente MQTT mínimo feito à mão
  (CONNECT/SUBSCRIBE/PUBLISH sobre TLS direto) usado pelo backend.
- `server/src/schema.ts` + `drizzle/*.sql` — tabelas e migrações.
- `package.json` — dependências. Atenção: `@hatch/space-sdk` é o SDK
  interno da plataforma onde o painel roda (caminho local substituído
  por placeholder) e `lucide-react` estava num caminho local, trocado
  por `*`. Sem esse SDK o projeto não compila fora da plataforma;
  este código roda como Espaço no Muse.
