#pragma once

// Copie este arquivo para secrets.h, na mesma pasta do sketch,
// preencha com os seus dados e NAO compartilhe o secrets.h.

// Wi-Fi da sua casa.
#define WIFI_SSID "NOME_DA_SUA_REDE"
#define WIFI_PASSWORD "SENHA_DA_SUA_REDE"

// MQTT (controle remoto pela nuvem). Preencha com os dados do
// seu cluster no HiveMQ Cloud (veja o README). Se deixar o
// MQTT_HOST como esta, o controle remoto fica desativado e o
// radio funciona normalmente, so sem MQTT.
#define MQTT_HOST "CONFIGURE_SEU_BROKER"
#define MQTT_PORT 8883
#define MQTT_USERNAME "USUARIO_DA_PLACA"
#define MQTT_PASSWORD "SENHA_DA_PLACA"
#define MQTT_TOPIC_PREFIX "esp32-radio"
