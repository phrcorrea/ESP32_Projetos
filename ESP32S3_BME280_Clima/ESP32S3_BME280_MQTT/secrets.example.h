#pragma once

// Copie este arquivo para secrets.h, preencha localmente e
// nunca compartilhe o secrets.h nem cole senhas em conversa
// ou repositorio. O .gitignore ja protege o secrets.h.

#define WIFI_SSID "NOME_DA_SUA_REDE"
#define WIFI_PASSWORD "SENHA_DA_SUA_REDE"

// Credencial MQTT propria deste projeto no MQTTY
// (https://mqtty.com), limitada ao prefixo esp32-clima.
// Usuario/senha da placa vao somente aqui, no secrets.h local.
#define MQTT_HOST "broker.mqtty.com"
#define MQTT_PORT 8883
#define MQTT_USERNAME "USUARIO_DA_PLACA_CLIMA"
#define MQTT_PASSWORD "SENHA_DA_PLACA_CLIMA"
#define MQTT_TOPIC_PREFIX "esp32-clima"
