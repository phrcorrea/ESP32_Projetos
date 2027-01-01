# Imagens compiladas e versionamento

Todas as imagens são compiladas **sem token** (conferido: nenhum token no
formato real) a partir do SDK oficial Muse Gadgets, commit `ac9724d` (até a 1.2.4, commit `14f8952`),
build `fnk0104b`, ESP-IDF v6.0.3. As imagens ficam nas releases do
repositório; aqui vai o inventário com tamanho e SHA-256.

| Imagem | O que é | Tamanho (bytes) | SHA-256 |
|---|---|---:|---|
| `muse-gadget-fnk0104b-sem-token-2026-12-31.bin` | Stock mesclada (bootloader + partições + app), gravar do offset `0x0` só na primeira vez | 2.494.464 | `efa500bd39df0039aa9ae8ecd6ae8fdb330b9069186c1636cafa370c7d281da9` |
| `muse-gadget-fnk0104b-sem-voz-app-2026-12-31.bin` | Só o app stock, sem voz falada (caminho de volta) | 2.363.392 | `af6a62b4dcf818f20712c2d3c8119449facf9a4e6d9832195fee25fa1a05fb07` |
| `muse-gadget-fnk0104b-voz-sem-token-2026-12-31.bin` | Só o app com voz ao vivo experimental, gravar no offset `0x20000` | 2.428.928 | `bab53c8f7abb8acb9c91faf69db3aee3844e3bfbd1a5aa05258212cad12ba8e6` |
| `muse-gadget-fnk0104b-voz-ota-v1.1.0-sem-token-2026-12-31.bin` | Versão 1.1.0: voz + comando `device.update` (OTA próprio) | 2.428.928 | `f06b4075caca30f70a0041c881a762c5a056fc9c8c50c44c9e506ac1078258dc` |
| `muse-gadget-fnk0104b-voz-ota-v1.1.1-sem-token-2026-12-31.bin` | Versão 1.1.1: prova do OTA (idêntica à 1.1.0 exceto a versão); release `amora-voz-v1.1.1` | 2.428.928 | `deba35fe2a397c485c69c2215635b0155515c2c7a37cdaaded0340eef3f160a9` |
| `muse-gadget-fnk0104b-voz-ota-amora-v1.2.0-sem-token-2026-12-31.bin` | Versão 1.2.0: identidade da Amora na tela (avatar sincronizado + animação); release `amora-voz-v1.2.0` | 2.560.000 | `be41e33813d38429b1ff52841ed298b8d3033a8a250ea6414c4a8c11cc4b4131` |
| `muse-gadget-fnk0104b-voz-ota-amora-v1.2.1-sem-token-2026-12-31.bin` | Versão 1.2.1: correção do avatar preso em "Waiting for Muse" (amarração tolerante + imagem embutida de reserva); release `amora-voz-v1.2.1` | 2.691.072 | `a5b1a48555026c5359bac1ce513f43e19e0852523efe2d27b65b4add5e5da8c0` |
| `muse-gadget-fnk0104b-voz-ota-amora-v1.2.2-sem-token-2026-12-31.bin` | Versão 1.2.2: imagem embutida regenerada da Amora aprovada a 88% do canvas, com precedência sobre a sincronizada desatualizada e geometria do rosto medida; release `amora-voz-v1.2.2` publicada; OTA provado, placa online na 1.2.2 | 2.691.072 | `a8c99841fd9dd7865ae3b52ddb7215216fde33f1113993dc3f90d91a20d26d6a` |

| `muse-gadget-fnk0104b-voz-ota-amora-v1.2.3-sem-token-2026-12-31.bin` | Versão 1.2.3: pose nova sentada de frente e identidade em duas camadas (corpo sem cabeça + cabecinha shape separado), piscada por olhos fechados e boca refinada em 12 níveis; release `amora-voz-v1.2.3` publicada; OTA provado, placa online na 1.2.3, mas identidade em camadas reprovada visualmente na placa (orelha ainda com problema) | 2.822.144 | `950154e1d60faaae21de08b2b211971286fd0a63e87444a4c4d508b4167c9ce0` |

| `muse-gadget-fnk0104b-voz-ota-amora-v1.2.4-sem-token-2026-12-31.bin` | Versão 1.2.4: identidade pixel-art em grade 120x120 desenhada por formas (sem foto), estados como no personagem stock, boca por nível da voz; release `amora-voz-v1.2.4` publicada; OTA provado, placa online na 1.2.4 | 2.560.000 | `147fe77bd80335fb55e005bf29293e2b3109e837be8dc85eb57147fe396e5aa0` |

Versionamento: a partir da 1.1.0, a versão é real e numerada
(`esp32/version.txt`, via `amora-voz.patch`); o descritor da imagem
carrega a versão, visível nas Configurações da placa e no registro da
sessão. Imagens anteriores saíam com a versão padrão do SDK.

| `muse-gadget-fnk0104b-voz-ota-amora-v1.2.5-sem-token-2026-12-31.bin` | Versão 1.2.5: base do SDK atualizada para `ac9724d` (inclui #1030 tileview), identidade desenhada lisa (opção A) no lugar da pixel-art, nome "Amora" em fonte um pouquinho maior; release `amora-voz-v1.2.5` a subir | 2.560.000 | `9f8d7014055363f7cf83bc48b89e422ab374f14a3fa6b15eccf8111c413ea635` |
