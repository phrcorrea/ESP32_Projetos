# App Controle do Rádio

Aplicativo web (Espaço no Muse) para comandar o rádio de internet ESP32-S3 de qualquer lugar: botões de reprodução (anterior/próxima), volume, favoritos, LED RGB e o **estado real da placa ao vivo** — inclusive quando o Paulo muda algo direto no touch do rádio.

## Como funciona

- **Comandos:** o app enfileira o comando (ex.: `volume=30`, `next`, `station=20`) e a Amora publica no tópico MQTT `esp32-radio/cmd` usando um token guardado no cofre do Muse. Nenhum token fica embutido no app, e o status de entrega é honesto: "na fila", "enviado" ou o erro real — nunca finge envio.
- **Estado ao vivo:** o backend do app assina `esp32-radio/state` e `esp32-radio/availability` com uma credencial MQTT **somente leitura**, salva pelo dono dentro do próprio app (a senha nunca volta para a tela nem vai para o navegador). Assim a tela mostra estação, música, volume e online/offline reais, com leituras abaixo de 1 segundo. O leitor é único no servidor — uma conexão por vez, inícios espaçados de 4 s e backoff exponencial se o broker recusar (código 3) — para nunca martelar o MQTTY.
- **Tela simplificada (29/12/2026):** sem aba de comandos recentes; a tela principal é só o rádio (player com anterior/próxima, volume, RGB), sem lista de estações e a configuração da credencial de leitura fica minimizada, recolhida atrás de um toque no fim da página.
- **Segurança:** credenciais separadas por papel — a placa tem a dela (no `secrets.h` do firmware), quem comanda tem outra, e a leitura do estado usa uma terceira, só de leitura, limitada ao prefixo `esp32-radio/`. Nenhuma senha está neste código; confira você mesmo: só há os campos onde o dono cola a credencial em tempo de uso.

## Estrutura

- `client/src/App.tsx` — a tela do controle (React): player, volume, RGB, estado ao vivo.
- `client/src/api.ts`, `main.tsx`, `theme.css` — ligação com o backend e visual.
- `server/src/actions.ts` — ações do app: fila de comandos com status, leitura do estado, salvar/apagar a credencial de leitura.
- `server/src/privileged.ts` — leitor MQTT do backend (WebSocket seguro para o broker, pacote MQTT mínimo feito à mão, sem biblioteca externa).
- `server/src/schema.ts` — tabelas do app (comandos, estado, configuração).

Este código roda na plataforma de Espaços do Muse; fora dela, serve como referência da arquitetura: fila de comandos com status honesto + leitura de estado retido via MQTT, sem segredo no cliente.

---

Parte do projeto do rádio: veja o firmware e o README principal na pasta acima.
