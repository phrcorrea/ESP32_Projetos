# Amora Voz ESP32S3 — v0.1.1 (etapa 1: gravar e tocar de volta)

Terminal de voz da Amora na placa **ES3C28P** (a mesma do rádio de internet,
que fica pausado; o firmware do rádio v1.5.4 continua guardado nos arquivos
e no GitHub para regravar quando quiser).

Esta etapa é um **diagnóstico local, sem rede** — não é a fundação do firmware final. Depois do vídeo de referência sobre Muse Gadgets, o caminho principal passou a ser o SDK oficial da Meta (a placa Freenove FNK0104B, mesmo hardware da ES3C28P, já é suportada); esta prova serve para confirmar microfone e alto-falante isolados de conta, token e rede: tocar na tela, gravar
5 segundos pelo microfone da placa e tocar de volta no alto-falante dela.
Sem Wi-Fi, sem servidor, sem MQTT. O áudio fica só num buffer em PSRAM e
some no reset ou na próxima gravação. Nenhum segredo é necessário.

## O que foi reaproveitado e o que é novo

- Reaproveitado do rádio v1.5.4, já provado na placa: pinagem, inicialização
  do codec ES8311 (saída/DAC), I2S a 44,1 kHz 16 bits, tela ILI9341 e touch
  FT6336G com o mapeamento de coordenadas validado.
- Novo: a entrada do microfone. I2S DIN no **GPIO6** (pinagem do fabricante
  da ES3C28P: `I2S_DO=IO8` é a saída para o alto-falante, `I2S_DI=IO6` é a
  entrada do microfone) e os registradores do ADC do ES8311
  (0x14 = Mic1p-Mic1n com PGA +30 dB, 0x15 = rampa suave, 0x16 = escala
  +24 dB, 0x17 = volume do ADC +4,5 dB).
- Como o canal do ADC (esquerdo ou direito) ainda não foi provado, a gravação
  guarda os dois canais, mede pico e RMS de cada um, toca o mais forte e
  imprime os números no Serial. A reprodução normaliza o volume (ganho
  limitado entre 0,25× e 4×) para não estourar nem ficar inaudível.

## Pinagem usada

| Função | GPIO |
|---|---|
| I2S MCLK / BCLK / DIN (mic) / LRC / DOUT (alto-falante) | 4 / 5 / **6** / 7 / 8 |
| I2C SDA / SCL (ES8311 0x18 + touch 0x38) | 16 / 15 |
| Habilitação do amplificador FM8002E (ativo em LOW) | 1 |
| LCD CS / DC / SCK / MOSI / MISO / BL | 10 / 46 / 12 / 11 / 13 / 45 |
| Touch RST / INT | 18 / 17 |
| Botão BOOT (alternativa ao toque para gravar) | 0 |

## Como gravar na placa

1. Abra `Amora_Voz_ESP32S3_v0_1_0.ino` no Arduino IDE.
3. Bibliotecas: **Adafruit GFX Library** e **Adafruit ILI9341** (as mesmas do
   rádio; a dependência Adafruit BusIO vem junto). `Wire`, `SPI` e
   `driver/i2s.h` vêm do pacote esp32.
4. Configurações da placa:
   - Placa: **ESP32S3 Dev Module**
   - Pacote de placas **esp32 3.3.x** (na 4.0.0 o `driver/i2s.h` legado foi
     removido e a compilação falha nesse include; voltar para 3.3.x afeta
     também os outros projetos Arduino, confira antes)
   - **PSRAM: OPI PSRAM**
   - **USB CDC On Boot: Enabled**
   - Flash Size: **16MB**
5. Selecione a porta COM da placa, compile e grave (se o upload falhar com a porta ocupada, feche o Monitor Serial e tente de novo). Depois abra o Monitor Serial em **115200**.

## O que deve acontecer (prova passa/falha)

Protocolo da prova (reproduzível): placa a cerca de **25 cm**, uma gravação
em **silêncio** e **três** com a mesma frase, esperando aparecer GRAVANDO
para começar a falar.

Passa se, nesta ordem:

1. A tela mostra **AMORA VOZ** com o botão vermelho **GRAVAR 5s** e o Serial
   mostra `[ES8311] Chip ID reg 0xFD = 0x83`, `[I2S] Full-duplex 44100 Hz`
   e `[OK] Toque em GRAVAR...`.
2. Ao tocar em GRAVAR, a tela mostra PREPARE-SE e depois **GRAVANDO** com
   contagem e barra de nível mexendo enquanto você fala.
3. Em seguida a tela mostra **TOCANDO** e você ouve sua própria voz no
   alto-falante da placa, inteligível nas três tentativas.
4. Nas linhas `[REC]` do Serial: canal escolhido consistente nas três
   frases, pico entre **1.000 e 30.000**, RMS da voz pelo menos **5× o RMS
   do silêncio** e amostras saturadas abaixo de **1%** dos quadros
   (menos de ~2.200). Anote pico, RMS, canal, saturação e ganho das quatro
   gravações e mande para a Amora.

Falha (e o que o Serial denuncia):

- Pico perto de zero nos dois canais: microfone/ADC não entregou áudio
  (conferir DIN GPIO6 e registradores do ADC).
- Muitas amostras saturadas e voz estourada: ganho do ADC alto demais.
- Voz muito baixa mesmo com a normalização: ganho baixo ou microfone longe.
- Tela de ERRO: PSRAM desligada no IDE, codec sem responder ou falha de I2S;
  a tela e o Serial dizem qual.

Extras: depois de gravar, a tela ganha os botões **GRAVAR** e **TOCAR**;
tocar na tela durante a reprodução para; no Monitor Serial, `g` grava,
`p` toca de novo e `s` mostra status; o botão BOOT também grava.

## Voltar ao rádio

Regrave o firmware do rádio v1.5.4 (ZIP guardado e cópia no GitHub em
`ESP32_Projetos/ESP32S3_Internet_Radio`), com o seu `secrets.h` local de
sempre. Nada do rádio se perde com esta etapa.

## Estado da verificação

- Varredura determinística do código (strings, versão, includes, segredos) e
  compilação de sintaxe com cabeçalhos simulados: feitas antes da entrega.
- Compilação real no Arduino IDE e teste na placa: **ainda não feitos** —
  não há toolchain ESP32 neste ambiente. A primeira compilação e a prova do
  microfone são o teste desta etapa.

## Prompt de juiz hostil (Modo SpaceX)

Cole numa IA de outra empresa, com o conteúdo do `.ino` no fim:

> Você é um juiz hostil de firmware embarcado. Avalie o código abaixo
> (ESP32-S3, placa ES3C28P, codec ES8311, I2S legado do pacote esp32 3.3,
> gravar 5 s do microfone e tocar de volta, sem rede). Dê nota de 0 a 10 por
> rubrica: correção de pinagem/registradores, segurança de memória, estados
> de erro, qualidade da prova (a etapa prova o que promete?) e simplicidade.
> Liste primeiro os furos mais graves, com linha e consequência prática na
> placa real; depois os menores. Não elogie sem evidência e não invente
> pinagem: DIN=GPIO6, DOUT=GPIO8, MCLK=4, BCLK=5, LRC=7, I2C SDA=16/SCL=15,
> amplificador no GPIO1 ativo em LOW.
