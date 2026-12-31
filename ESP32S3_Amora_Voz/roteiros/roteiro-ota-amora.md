# Roteiro OTA da Amora — terminal de voz (2026-12-31)

## O que muda
A imagem **1.1.0** adiciona um comando nosso, `device.update`, acionável só
pela sessão pareada do Muse (a Amora manda; ninguém na rede local consegue).
Ela baixa a imagem nova por HTTPS, grava no slot de reserva (ota_1), mantém
token/Wi-Fi/pareamento e reinicia na versão nova. URL sem HTTPS é recusada, e
imagem que não seja mais nova que a rodando também (salvo `force`).

## Passo único pelo cabo (1.1.0)
Gravar **só o app**, no offset `0x20000`, como na versão com voz. Troque
`COMx` pela porta da placa. Nunca use `py` nesta máquina.

```
python -m esptool --chip esp32s3 -p COMx -b 460800 --before default-reset --after hard-reset write-flash --flash-mode dio --flash-size keep --flash-freq 80m 0x20000 muse-gadget-fnk0104b-voz-ota-v1.1.0-sem-token-2026-12-31.bin
```

Depois ela reinicia e volta online como MuseGadget-783620, sem setup novo.
Nas Configurações da placa a versão aparece como `1.1.0+g14f8952d.dirty`.
Confira que a chamada de voz (toque rápido no BOOT) continua funcionando.

## Prova do OTA (1.1.1, sem cabo)
1. A imagem de prova 1.1.1 fica hospedada num endereço HTTPS (hospedagem a
   aprovar; ver requisitos abaixo).
2. A Amora dispara `device.update` com essa URL pela sessão pareada.
3. Na tela: status de atualização e, ao terminar, a placa reinicia sozinha.
4. Ela volta online já na 1.1.1 (versão visível nas Configurações e no
   registro da sessão), pareamento preservado, voz funcionando.
5. Se o download falhar ou a imagem não passar na conferência, nada é
   gravado e ela continua na 1.1.0; o motivo fica no log serial
   (`device.update: result=...`).

## Voltar atrás pelo cabo
Mesmo comando, trocando o arquivo, sempre no offset `0x20000`:
- `muse-gadget-fnk0104b-voz-sem-token-2026-12-31.bin` — versão com voz atual
  (sem gatilho OTA);
- `muse-gadget-fnk0104b-sem-voz-app-2026-12-31.bin` — versão stock sem voz.
Nunca grave imagem mesclada do offset 0: apaga o pareamento.

## Requisitos da hospedagem HTTPS da imagem de prova
- HTTPS público com certificado válido (a placa recusa HTTP e redirecionamento
  para fora de HTTPS);
- servir o arquivo `.bin` de ~2,43 MB como download direto
  (`application/octet-stream`), sem página intermediária nem login;
- suportar download completo sem cortes (a placa desiste se ficar 30 s sem
  receber bytes ou passar de 10 min no total);
- redirecionamentos, se houver, só para outro HTTPS.

## Ressalvas
- Compilar não prova o OTA: a prova é a placa atualizar sozinha e voltar na
  1.1.1 falando.
- O comando aceita a URL que a Amora enviar pela sessão pareada; por isso a
  hospedagem e a URL são aprovadas antes, e `force` fica desligado no uso
  normal.
- Builds sem token: nenhuma imagem aqui carrega o token SDK.
