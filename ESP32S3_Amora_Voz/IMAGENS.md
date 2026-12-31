# Imagens compiladas e versionamento

Todas as imagens são compiladas **sem token** (conferido: nenhum token no
formato real) a partir do SDK oficial Muse Gadgets, commit `14f8952`,
build `fnk0104b`, ESP-IDF v6.0.3. As imagens ficam nas releases do
repositório; aqui vai o inventário com tamanho e SHA-256.

| Imagem | O que é | Tamanho (bytes) | SHA-256 |
|---|---|---:|---|
| `muse-gadget-fnk0104b-sem-token-2026-12-31.bin` | Stock mesclada (bootloader + partições + app), gravar do offset `0x0` só na primeira vez | 2.494.464 | `efa500bd39df0039aa9ae8ecd6ae8fdb330b9069186c1636cafa370c7d281da9` |
| `muse-gadget-fnk0104b-sem-voz-app-2026-12-31.bin` | Só o app stock, sem voz falada (caminho de volta) | 2.363.392 | `af6a62b4dcf818f20712c2d3c8119449facf9a4e6d9832195fee25fa1a05fb07` |
| `muse-gadget-fnk0104b-voz-sem-token-2026-12-31.bin` | Só o app com voz ao vivo experimental, gravar no offset `0x20000` | 2.428.928 | `bab53c8f7abb8acb9c91faf69db3aee3844e3bfbd1a5aa05258212cad12ba8e6` |
| `muse-gadget-fnk0104b-voz-ota-v1.1.0-sem-token-2026-12-31.bin` | Versão 1.1.0: voz + comando `device.update` (OTA próprio) | 2.428.928 | `f06b4075caca30f70a0041c881a762c5a056fc9c8c50c44c9e506ac1078258dc` |
| 1.1.1 (prova do OTA) | Idêntica à 1.1.0 exceto a versão; vai numa release para a primeira atualização pelo ar | pendente | pendente |

Versionamento: a partir da 1.1.0, a versão é real e numerada
(`esp32/version.txt`, via `ota-amora.patch`); o descritor da imagem
carrega a versão, visível nas Configurações da placa e no registro da
sessão. Imagens anteriores saíam com a versão padrão do SDK.
