#pragma once

// Ajuste somente se a sua placa usar outros pinos livres.
// Placa do projeto: ESP32-S3 N16R8. Numa DevKit N16R8 tipica,
// SDA=GPIO8 e SCL=GPIO9 sao o I2C padrao e ficam livres.
#define BME280_SDA_PIN 8
#define BME280_SCL_PIN 9

// Display OLED SSD1306 0,96" 128x64 (opcional), no mesmo
// barramento I2C do BME280. Endereco usual 0x3C; se nao
// responder, o firmware tenta 0x3D. Sem display ligado,
// a estacao funciona normalmente.
#define OLED_I2C_ADDRESS 0x3C

// Intervalo inicial entre publicacoes, em segundos.
// Pode ser alterado pelo comando MQTT interval=5..3600.
#define DEFAULT_PUBLISH_INTERVAL_S 10

// Pressao ao nivel do mar usada apenas para estimar altitude.
// Sao Paulo fica em altitude elevada; ajuste com uma referencia
// local se quiser altitude mais fiel. Temperatura, umidade e
// pressao absoluta nao dependem deste valor.
#define SEA_LEVEL_PRESSURE_HPA 1013.25f

// LDR de iluminacao ambiente (v1.5.0): divisor de tensao
// 3V3 -> LDR -> GPIO4 (ADC1) -> resistor de 10k -> GND.
// Mais luz = resistencia do LDR menor = tensao maior no pino.
// GPIO4 e ADC1 (convive com Wi-Fi; ADC2 nao), nao e strapping,
// USB (19/20), I2C (8/9) nem PSRAM octal (35/36/37).
// GPIO5, GPIO6 e GPIO7 (tambem ADC1) servem como alternativa;
// GPIO13 e ADC2 e conflita com o Wi-Fi: nao usar.
#define LDR_ADC_PIN 4
