#pragma once
// Paginas do OLED alternadas por dois toques (v1.8.0): logica
// pura, sem Arduino/GFX, para rodar igual na placa (displayTask)
// e na simulacao host (testes/sim_oled_pages.cpp inclui este
// arquivo). O desenho em si fica no sketch (Adafruit GFX).
//
// Ciclo: clima -> cubo 3D -> nivel/barras -> clima. Cada dois
// toques avancam a pagina e (re)armam a janela de ~30 s em
// brilho normal, mesmo no modo noturno ou com display=off; ao
// expirar, volta para a pagina do clima e o brilho/dim/off
// anteriores sao restaurados pela displayTask (nunca prende o
// usuario numa pagina MPU). Sensor ausente no meio da janela:
// a pagina MPU mostra aviso honesto ate expirar (dois toques
// nao acontecem sem sensor, entao o ciclo nao entra ausente).
//
// Cubo: 8 vertices/12 arestas, rotacao por pitch/roll do
// acelerometro filtrado (EMA do detector) mais um angulo de
// camera FIXO no desenho (view roll +18 graus, view yaw -28
// graus), que da a profundidade da previa aprovada mesmo em
// repouso. Yaw do sensor e omitido de proposito: sem
// magnetometro ele deriva e nao ha norte absoluto para
// mostrar; o angulo fixo nao e medida, e so a camera.
// Convencao de eixos (gravidade em
// repouso = vetor a): pitch = atan2(-ax, sqrt(ay^2+az^2)),
// roll = atan2(ay, az), em graus.
#include <stdint.h>
#include <math.h>

enum OledPageCode {
  OLED_PAGE_CLIMA = 0, OLED_PAGE_CUBO, OLED_PAGE_NIVEL
};
static const uint32_t OLED_PAGE_WAKE_MS = 30000;  // v1.8.3: 15->30 s p/ brincar com cubo/bolha

struct OledPages {
  int page = OLED_PAGE_CLIMA;
  bool wakeArmed = false;
  uint32_t wakeUntilMs = 0;
};

// Dois toques: avanca no ciclo e renova a janela de 30 s.
static inline void oledPagesDoubleTap(OledPages &p, uint32_t nowMs) {
  p.page = (p.page + 1) % 3;
  p.wakeArmed = true;
  p.wakeUntilMs = nowMs + OLED_PAGE_WAKE_MS;
}

static inline bool oledPagesWakeActive(const OledPages &p, uint32_t nowMs) {
  return p.wakeArmed && (int32_t)(nowMs - p.wakeUntilMs) < 0;
}

// Chamado a cada volta da displayTask. Retorna true se a janela
// expirou agora (pagina forcada de volta ao clima).
static inline bool oledPagesTick(OledPages &p, uint32_t nowMs) {
  if (p.wakeArmed && (int32_t)(nowMs - p.wakeUntilMs) >= 0) {
    p.wakeArmed = false;
    p.page = OLED_PAGE_CLIMA;
    return true;
  }
  return false;
}

static inline const char *oledPageName(int page) {
  switch (page) {
    case OLED_PAGE_CUBO: return "cubo";
    case OLED_PAGE_NIVEL: return "nivel";
    default: return "clima";
  }
}

// Pitch/roll a partir do vetor de gravidade filtrado (g).
static inline void oledPitchRollDeg(float ax, float ay, float az,
                                    float *pitchDeg, float *rollDeg) {
  const float rad2deg = 57.2957795f;
  *pitchDeg = atan2f(-ax, sqrtf(ay * ay + az * az)) * rad2deg;
  *rollDeg = atan2f(ay, az) * rad2deg;
}

// Cubo wireframe: vertices (+-1,+-1,+-1) rotacionados por roll
// (eixo X) e pitch (eixo Y), projecao em perspectiva fraca.
// Centro/escala da previa aprovada (cubo grande, ocupando a
// tela); em pitch/roll extremos os vertices continuam dentro
// de 128x64 (simulacao host varre a grade inteira e confere),
// podendo encostar no cabecalho/rodape so nesses extremos.
static const float OLED_CUBE_CX = 63.0f;
static const float OLED_CUBE_CY = 31.0f;
static const float OLED_CUBE_SCALE = 17.0f;
static const float OLED_CUBE_CAM = 8.0f;  // distancia da camera
static const float OLED_CUBE_VIEW_ROLL_DEG = 18.0f;
static const float OLED_CUBE_VIEW_YAW_DEG = -28.0f;

static inline void oledCubeVertex(int idx, float pitchDeg, float rollDeg,
                                  float *outX, float *outY) {
  float x = (idx & 1) ? 1.0f : -1.0f;
  float y = (idx & 2) ? 1.0f : -1.0f;
  float z = (idx & 4) ? 1.0f : -1.0f;
  const float deg2rad = 0.0174532925f;
  // Sensor: roll em torno de X, pitch em torno de Y.
  // Camera fixa: roll/yaw de desenho (nao e yaw do sensor).
  const float angles[4] = {rollDeg, pitchDeg, OLED_CUBE_VIEW_ROLL_DEG,
                           OLED_CUBE_VIEW_YAW_DEG};
  for (int i = 0; i < 4; i++) {
    float c = cosf(angles[i] * deg2rad), s = sinf(angles[i] * deg2rad);
    if ((i & 1) == 0) {  // eixo X
      float y1 = y * c - z * s;
      z = y * s + z * c;
      y = y1;
    } else {  // eixo Y
      float x1 = x * c + z * s;
      z = -x * s + z * c;
      x = x1;
    }
  }
  float persp = OLED_CUBE_CAM / (OLED_CUBE_CAM + z);
  *outX = OLED_CUBE_CX + x * OLED_CUBE_SCALE * persp;
  *outY = OLED_CUBE_CY + y * OLED_CUBE_SCALE * persp;
}

// 12 arestas entre os 8 vertices (indices por bits x/y/z).
static const uint8_t OLED_CUBE_EDGES[12][2] = {
    {0, 1}, {1, 3}, {3, 2}, {2, 0},  // face z=-1
    {4, 5}, {5, 7}, {7, 6}, {6, 4},  // face z=+1
    {0, 4}, {1, 5}, {2, 6}, {3, 7},  // ligacoes
};

// Bolha do nivel: deslocamento (px) a partir de pitch/roll,
// saturando em +-30 graus e com clamp radial para a bolha
// nunca sair do circulo (maxOffset = raio - raioBolha - 1).
// Convencao: a bolha foge para o lado alto, oposto a projecao
// da gravidade (roll positivo = lado +ay para baixo -> bolha
// para a esquerda; pitch positivo = lado -ax para baixo ->
// bolha para baixo na tela, eixo ax apontando p/ baixo).
static inline void oledBubbleOffset(float pitchDeg, float rollDeg,
                                    float maxOffset, float *outX,
                                    float *outY) {
  float fx = -rollDeg / 30.0f;
  float fy = pitchDeg / 30.0f;
  if (fx > 1.0f) fx = 1.0f;
  if (fx < -1.0f) fx = -1.0f;
  if (fy > 1.0f) fy = 1.0f;
  if (fy < -1.0f) fy = -1.0f;
  float ox = fx * maxOffset, oy = fy * maxOffset;
  float m = sqrtf(ox * ox + oy * oy);
  if (m > maxOffset && m > 0.0f) {
    ox *= maxOffset / m;
    oy *= maxOffset / m;
  }
  *outX = ox;
  *outY = oy;
}

// Barra dos eixos: comprimento com sinal (px) a partir do zero
// central, saturando em fullScale (g p/ accel, graus/s p/ gyro).
static inline int oledBarPx(float value, float fullScale, int halfWidthPx) {
  float f = value / fullScale;
  if (f > 1.0f) f = 1.0f;
  if (f < -1.0f) f = -1.0f;
  return (int)lroundf(f * (float)halfWidthPx);
}
