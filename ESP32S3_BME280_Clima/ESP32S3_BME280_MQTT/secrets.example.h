#pragma once

// MODELO DUMMY - nao contem segredo nenhum.
//
// Desde a v1.4.0 as credenciais vivem na NVS da placa depois da
// primeira gravacao. Este arquivo so e necessario para
// provisionar uma placa nova (ou trocar as credenciais):
// copie para secrets.h, preencha com os valores reais, APAGUE a
// linha do SECRETS_ARE_DUMMY abaixo e grave via USB. Na primeira
// boot o firmware migra os valores para a NVS; depois disso o
// secrets.h pode sair da pasta e as atualizacoes OTA usam
// binario generico, sem segredo compilado.
//
// Com SECRETS_ARE_DUMMY definido (ou valores comecando com
// TROQUE), o firmware trata o build como generico: nunca grava
// placeholder na NVS e nunca sobrescreve credencial boa.
// Nunca compartilhe o secrets.h real nem cole senhas em
// conversa ou repositorio. O .gitignore ja protege o secrets.h.

#define SECRETS_ARE_DUMMY 1

#define WIFI_SSID "TROQUE_NOME_DA_SUA_REDE"
#define WIFI_PASSWORD "TROQUE_SENHA_DA_SUA_REDE"

// Credencial MQTT propria deste projeto no MQTTY
// (https://mqtty.com), limitada ao prefixo esp32-clima.
// Usuario/senha da placa vao somente no secrets.h local de
// provisionamento; depois da migracao ficam so na NVS.
#define MQTT_HOST "broker.mqtty.com"
#define MQTT_PORT 8883
#define MQTT_USERNAME "TROQUE_USUARIO_DA_PLACA_CLIMA"
#define MQTT_PASSWORD "TROQUE_SENHA_DA_PLACA_CLIMA"
#define MQTT_TOPIC_PREFIX "esp32-clima"
