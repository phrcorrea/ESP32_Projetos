#pragma once
// Detector de movimento do MPU-6050 (v1.8.0; identidade/sanidade
// do clone 0x74 na v1.8.1; sensibilidade dos dois toques nas
// v1.8.2/v1.8.3; fechamento pelo vale na v1.8.4): logica pura,
// Arduino/Wire, para rodar igual na placa (mpuTask, 200 Hz) e na
// simulacao host (testes/sim_motion.cpp inclui este arquivo).
// Entrada: amostra ja convertida (g e graus/s) + millis().
// Saida: estado, ultimo evento, contadores e flags de baseline.
//
// Limiares (ajustaveis apos o teste fisico na protoboard):
//   mexida   atividade (desvio >0,12 g ou gyro >25 dps) somando
//            >=350 ms de "score" (quietude desconta em dobro);
//            dois toques curtos nao somam isso, chacoalhar soma.
//   inclinada tilt vs baseline >20 graus por 1 s (sai <12 por 1 s).
//   queda    queda livre (|a|<0,35 g por >=60 ms) + impacto
//            (|a|>1,8 g ou desvio >1,2 g) em ate 500 ms, OU giro
//            brusco de orientacao (>35 graus em ~300 ms com desvio
//            de pico >0,4 g). Estado "fall" dura 10 s.
//   2 toques dois picos de desvio vs baseline 0,11..1,6 g,
//            duracao <=450 ms, intervalo entre picos 120..1000
//            ms, pausa real entre eles (desvio vs baseline
//            <0,09 g por >=30 ms), jerk de subida >=2,8 g/s e
//            direcao do pico parecida nos dois (dot>0,2):
//            vibracao/balanco alternam a direcao e nao contam.
//            (v1.8.2 afrouxou limiar/janela apos o teste real de
//            Paulo em 2027-01-01; v1.8.3, apos "os toques ainda
//            estao dificeis", ataca o pico achatado pelo DLPF
//            de 44 Hz a 100 Hz -- placa passa a DLPF 94/98 Hz a
//            200 Hz -- e as travas que rejeitavam o 2o toque
//            sobre o ringing do 1o: pausa/subida rigidas saem,
//            entram jerk+direcao. Todo candidato >=0,08 g gera
//            tapLog com amplitude/jerk/motivo p/ o Serial.
//            v1.8.4, apos o Serial real de 2027-01-01 23:35
//            (toque 0,38-0,39 g, jerk 97-169 g/s, ringing de
//            ~700 ms rejeitado por duracao): candidato fecha
//            pelo vale pos-pico, pausa vira vale relativo e a
//            cauda fraca e ignorada sem apagar a sequencia.)
// Baseline: vetor de gravidade em repouso. Sem baseline salvo,
// auto-calibra apos 3 s parado; com baseline salvo (NVS) nunca
// sobrescreve sozinho (boot inclinado pos-queda nao apaga a
// referencia). Calibracao manual espera 1 s parado, prazo 10 s.
// Bias do giroscopio: o offset de repouso e estimado so com o
// acelerometro indicando repouso (desvio <0,04 g e |a| ~1 g por
// 1 s, gyro estavel e |media| <=45 graus/s) e subtraido antes
// de toda a deteccao; corrGx/Y/Z sao o gyro corrigido publicado.
// Sem estimativa ainda, gyro sozinho nao gera "moved" (bias de
// 12-30 graus/s em repouso nao e mexida; desvio de aceleracao
// continua gerando). Depois, o bias acompanha devagar (EMA) so
// em repouso sustentado e com gyro corrigido pequeno: movimento
// real (desvio alto, |a| fora de 1 g ou giro grande) nao ensina
// bias. Rotacao lenta em torno do eixo da gravidade e, por
// fisica, indistinguivel de bias pelo acelerometro; o teto de
// 45 graus/s e a exigencia de repouso limitam esse aprendizado.
// Contadores (todos em RAM, zeram no boot): baselineCount so
// anda ao aplicar baseline nova (auto ou manual);
// calibrateFailCount so anda ao recusar/expirar calibracao
// pedida. Sao a confirmacao honesta para o painel.
#include <stdint.h>
#include <math.h>

enum MotionStateCode {
  MOTION_STILL = 0, MOTION_MOVED, MOTION_TILTED, MOTION_FALL, MOTION_ABSENT
};
enum MotionEventCode {
  MOTION_EV_NONE = 0, MOTION_EV_MOVED, MOTION_EV_TILTED,
  MOTION_EV_FALL, MOTION_EV_DOUBLE_TAP
};
// Mascara de eventos disparados num passo (pode vir mais de um).
static const int MOTION_BIT_MOVED = 1;
static const int MOTION_BIT_TILTED = 2;
static const int MOTION_BIT_FALL = 4;
static const int MOTION_BIT_DOUBLE_TAP = 8;

struct MotionSample {
  float ax = 0, ay = 0, az = 0;  // g
  float gx = 0, gy = 0, gz = 0;  // graus/s
};

// Identidade aceita no WHO_AM_I (registrador 0x75), v1.8.1:
// 0x68 = MPU-6050 genuino; 0x74 = clone compativel documentado
// (a biblioteca Electronic Cats/i2cdevlib aceita esse ID no
// testConnection; modulo real de Paulo respondeu 0x74 em 0x68
// com LED aceso e fiacao conferida em 2027-01-01). O bit 0 e
// reservado no registrador, entao 0x69/0x75 sao os mesmos IDs
// com o bit reservado ligado. Nenhum outro valor entra: clone
// desconhecido segue ausente, nao "mais ou menos compativel".
static inline bool mpuWhoAmIAccepted(uint8_t who) {
  uint8_t id = (uint8_t)(who & 0xFE);
  return id == 0x68 || id == 0x74;
}

// Trava de sanidade pos-init (v1.8.1): mesmo com ID aceito, so
// declara o sensor presente se a magnitude do acelerometro
// (ja convertido a +-2 g, 16384 LSB/g) ficar numa faixa larga
// em torno de 1 g. Pega clone com escala/mapa diferente (ex.:
// magnitude ~2 g ou ~0,5 g em repouso) e leitura zerada, sem
// exigir repouso perfeito: inclinado continua ~1 g, e a tarefa
// usa a mediana de varias amostras p/ nao reprovar por um
// tranco isolado. Fora da faixa = ausente, re-detecta em 5 s.
static inline bool mpuAccelMagnitudePlausible(float magnitudeG) {
  return magnitudeG >= 0.5f && magnitudeG <= 1.5f;
}

// Parametros dos dois toques (v1.8.4, ver cabecalho). O
// candidato fecha pelo VALE pos-pico (dev < max(0,07 g, 60% do
// pico) por 10 ms), nao pela cauda: no teste real de Paulo
// (2027-01-01 23:35, v1.8.3) o toque na protoboard foi forte
// (0,38-0,39 g, jerk 97-169 g/s) mas o ringing manteve o
// desvio alto por ~700 ms, o detector fundiu toque+cauda num
// candidato so e rejeitou por duracao (720/705 ms), apagando
// a sequencia. Fechar no vale resolve o pico em ~100-250 ms e
// libera o 2o toque, que cai dentro da cauda do 1o.
// Limiar mantido em 0,11 g: os candidatos fracos do mesmo
// Serial (0,08-0,10 g, jerk 0,7-4,2 g/s) eram ringing, nao
// toque -- baixar o limiar aceitaria a cauda como 2o toque.
static const float TAP_MIN_DEV_G = 0.11f;
static const float TAP_MAX_DEV_G = 1.6f;
static const float TAP_END_MIN_G = 0.07f;
static const float TAP_END_FRAC = 0.60f;
static const uint32_t TAP_END_MS = 10;
// Rede de seguranca do fechamento: passado este tempo do pico
// com o desvio ja caindo (<85% do pico), fecha mesmo sem vale
// limpo. Plato sustentado perto do pico nao fecha aqui e segue
// rejeitado por duracao (mexida nao e toque).
static const uint32_t TAP_CLOSE_AFTER_PEAK_MS = 200;
static const float TAP_CLOSE_FALL_FRAC = 0.85f;
static const float TAP_QUIET_DEV_G = 0.09f;
static const uint32_t TAP_QUIET_MS = 30;
// Pausa entre toques = VALE relativo: dev abaixo de
// max(0,09 g, 45% da amplitude do 1o toque) por >=10 ms apos o
// 1o pico. A pausa absoluta antiga (<0,09 g por 30 ms) nunca
// acontecia sobre o ringing (residual 0,08-0,15 g por ~700 ms
// no Serial real). A quietude sustentada continua registrada
// a parte: ela e quem absolve um 2o toque bem mais fraco que
// o 1o (ver trava de ringing abaixo).
static const float TAP_VALLEY_FRAC = 0.45f;
static const uint32_t TAP_VALLEY_MS = 10;
// Trava de ringing: candidato mais fraco que o 1o toque
// (<75% da amplitude; ringing decai), sem impulso de verdade
// (jerk/amplitude >= 150/s; toque real no Serial: 173-445/s)
// nem subida de toque (>= 95/s) apos quietude desde o 1o
// pico e cauda do 1o toque, nao um 2o toque: e ignorado SEM
// apagar a sequencia nem virar novo 1o toque. Vibracao
// sustentada nao passa aqui (amplitude nao decai) e continua
// barrada pela direcao alternada.
static const float TAP_RINGING_AMP_FRAC = 0.75f;
static const uint32_t TAP_MAX_DURATION_MS = 450;
static const uint32_t TAP_MIN_INTERVAL_MS = 120;
static const uint32_t TAP_MAX_INTERVAL_MS = 1000;
static const uint32_t TAP_EXPIRY_MS = 1600;
// Jerk minimo do pico (g/s): toque e impulso; balanco lento de
// 0,20 g a 2 Hz tem jerk maximo ~2,5 g/s e fica fora mesmo com
// o limiar baixo. Direcao: os dois picos no mesmo ponto da
// protoboard apontam parecido (dot dos vetores unitarios de
// desvio no pico > 0,2); vibracao/balanco/ringing alternam o
// sinal a cada meio ciclo (dot ~ -1) e nunca fecham o par --
// o pico oposto vira um novo "primeiro toque".
static const float TAP_MIN_JERK_GPS = 2.8f;
static const float TAP_MIN_DIR_DOT = 0.2f;
// Subida lenta sustentada na faixa intermediaria (quietude..limiar)
// por >120 ms antes de cruzar = rampa, nao toque. (Substitui a
// trava antiga "quietude ha <=50 ms", que rejeitava o 2o toque
// quando o ringing do 1o mantinha o desvio acima da quietude.)
static const float TAP_MID_DEV_G = TAP_QUIET_DEV_G;
static const uint32_t TAP_MAX_MID_MS = 120;
// Log de candidato (Serial na tarefa): todo pico >=0,08 g que
// resolve (aceito ou rejeitado) preenche tapLog* e anda o
// tapLogSeq; a tarefa imprime com throttle. E o dado do proximo
// teste fisico: amplitude/jerk/duracao/intervalo + motivo.
static const float TAP_LOG_MIN_G = 0.08f;
enum TapLogReason {
  TAP_LOG_NONE = 0, TAP_LOG_FIRST, TAP_LOG_DOUBLE, TAP_LOG_WEAK,
  TAP_LOG_STRONG, TAP_LOG_GYRO, TAP_LOG_TILT, TAP_LOG_SLOW_RISE,
  TAP_LOG_DURATION, TAP_LOG_LOW_JERK, TAP_LOG_DIRECTION,
  TAP_LOG_INTERVAL, TAP_LOG_NO_QUIET, TAP_LOG_BLOCKED,
  TAP_LOG_RINGING
};
static inline const char *tapLogReasonText(int reason) {
  switch (reason) {
    case TAP_LOG_FIRST: return "aceito_1o";
    case TAP_LOG_DOUBLE: return "aceito_2o_double";
    case TAP_LOG_WEAK: return "rejeitado_fraco";
    case TAP_LOG_STRONG: return "rejeitado_forte";
    case TAP_LOG_GYRO: return "rejeitado_gyro";
    case TAP_LOG_TILT: return "rejeitado_inclinado";
    case TAP_LOG_SLOW_RISE: return "rejeitado_subida_lenta";
    case TAP_LOG_DURATION: return "rejeitado_duracao";
    case TAP_LOG_LOW_JERK: return "rejeitado_jerk_baixo";
    case TAP_LOG_DIRECTION: return "rejeitado_direcao";
    case TAP_LOG_INTERVAL: return "rejeitado_intervalo";
    case TAP_LOG_NO_QUIET: return "rejeitado_sem_pausa";
    case TAP_LOG_BLOCKED: return "rejeitado_bloqueado";
    case TAP_LOG_RINGING: return "rejeitado_ringing";
    default: return "nenhum";
  }
}

struct MotionDetector {
  // Baseline de orientacao (vetor unitario da gravidade em repouso).
  bool baselineOk = false;
  float baseX = 0, baseY = 0, baseZ = 1;
  // Saidas lidas pela tarefa/JSON.
  int state = MOTION_STILL;
  int lastEvent = MOTION_EV_NONE;
  float tiltDeg = 0;
  uint32_t eventsTotal = 0;
  uint32_t movedCount = 0;
  uint32_t fallCount = 0;
  uint32_t doubleTapCount = 0;
  uint32_t baselineCount = 0;       // so ao aplicar baseline nova
  uint32_t calibrateFailCount = 0;  // so recusa/expiracao pedida
  // Gyro corrigido do bias (graus/s): e o que a tarefa publica
  // no JSON/Serial; o cru nao sai da placa.
  float corrGx = 0, corrGy = 0, corrGz = 0;
  float gyroBiasX = 0, gyroBiasY = 0, gyroBiasZ = 0;
  bool gyroBiasKnown = false;
  // Flags de um passo: a tarefa consome (NVS/log/publish) e o
  // proximo motionStep() limpa.
  bool baselineChanged = false;
  bool calibrateFailed = false;

  // --- estado interno ---
  bool emaInit = false;
  float emaX = 0, emaY = 0, emaZ = 1;
  float activityScoreMs = 0;
  uint32_t lastStepMs = 0;
  bool movedEpisodeCounted = false;
  uint32_t lastMovedEventMs = 0;
  bool tiltedActive = false;
  uint32_t tiltAboveSinceMs = 0, tiltBelowSinceMs = 0;
  uint32_t fallUntilMs = 0, lastFallMs = 0;
  bool inFreefall = false, freefallArmed = false;
  uint32_t freefallStartMs = 0, freefallEndMs = 0;
  // Toques.
  bool tapPeakActive = false;
  int tapInvalidReason = TAP_LOG_NONE;
  uint32_t tapPeakStartMs = 0, tapPeakMs = 0, tapEndSinceMs = 0;
  float tapPeakAmp = 0, tapPeakJerk = 0;
  float tapDirX = 0, tapDirY = 0, tapDirZ = 0;      // no pico
  float lastTapDirX = 0, lastTapDirY = 0, lastTapDirZ = 0;
  bool haveLastTap = false, quietBetweenTaps = false;
  bool sustainedQuietBetween = false;  // <0,09 g por >=30 ms
  float lastTapAmp = 0;
  uint32_t lastTapMs = 0, lowQuietSinceMs = 0, midSinceMs = 0;
  uint32_t valleySinceMs = 0;
  uint32_t doubleTapRefractoryUntilMs = 0;
  // Amostra anterior p/ jerk; pico sub-limiar p/ log "fraco".
  bool prevInit = false;
  float prevAx = 0, prevAy = 0, prevAz = 0, prevDevBase = 0;
  bool subPeakActive = false, subBlocked = false;
  float subPeakAmp = 0, subPeakJerk = 0;
  uint32_t subPeakStartMs = 0;
  // Ultimo candidato resolvido (a tarefa loga ao ver seq novo).
  uint32_t tapLogSeq = 0;
  int tapLogReason = TAP_LOG_NONE;
  float tapLogAmp = 0, tapLogJerk = 0;
  uint32_t tapLogDurationMs = 0, tapLogIntervalMs = 0;
  // Historico de orientacao (EMA a cada 100 ms, anel de 4).
  float histX[4] = {0, 0, 0, 0}, histY[4] = {0, 0, 0, 0}, histZ[4] = {1, 1, 1, 1};
  uint32_t histMs[4] = {0, 0, 0, 0};
  int histIdx = 0;
  uint32_t lastHistMs = 0;
  float dynPeakRecent = 0;
  uint32_t dynPeakRecentMs = 0;
  // Calibracao.
  bool calibratePending = false;
  uint32_t calibrateDeadlineMs = 0, calibrateStillSinceMs = 0;
  uint32_t stillSinceMs = 0;
  // Estimativa de bias: janela de repouso do acelerometro.
  uint32_t biasRestSinceMs = 0;
  uint32_t biasSamples = 0;
  float biasSumX = 0, biasSumY = 0, biasSumZ = 0;
  float biasSumSqX = 0, biasSumSqY = 0, biasSumSqZ = 0;
};

static inline float motionVecMag(float x, float y, float z) {
  return sqrtf(x * x + y * y + z * z);
}
static inline float motionAngleDeg(float ax, float ay, float az,
                                   float bx, float by, float bz) {
  float ma = motionVecMag(ax, ay, az), mb = motionVecMag(bx, by, bz);
  if (ma < 0.2f || mb < 0.2f) return 0;
  float dot = (ax * bx + ay * by + az * bz) / (ma * mb);
  if (dot > 1.0f) dot = 1.0f;
  if (dot < -1.0f) dot = -1.0f;
  return acosf(dot) * 57.2957795f;
}

static inline void motionApplyBaseline(MotionDetector &d) {
  float m = motionVecMag(d.emaX, d.emaY, d.emaZ);
  if (m < 0.5f) return;
  d.baseX = d.emaX / m; d.baseY = d.emaY / m; d.baseZ = d.emaZ / m;
  d.baselineOk = true;
  d.baselineChanged = true;
  d.baselineCount++;  // confirmacao p/ painel: baseline nova aplicada
  d.tiltedActive = false;
  d.tiltAboveSinceMs = 0; d.tiltBelowSinceMs = 0;
  d.activityScoreMs = 0; d.movedEpisodeCounted = false;
  d.fallUntilMs = 0;
  d.haveLastTap = false; d.tapPeakActive = false;
  d.state = MOTION_STILL;
}

// Pedido manual (motion=calibrate): vale no proximo repouso de
// 1 s, com prazo de 10 s; a tarefa trata sensor ausente antes.
static inline void motionRequestCalibrate(MotionDetector &d, uint32_t nowMs) {
  d.calibratePending = true;
  d.calibrateDeadlineMs = nowMs + 10000;
  d.calibrateStillSinceMs = 0;
}

// Recusa de calibracao pedida fora do motionStep (sensor ausente
// na hora do pedido, ou sumiu com pedido pendente): conta a
// falha e cancela o pendente. A tarefa publica o contador.
static inline void motionRefuseCalibrate(MotionDetector &d) {
  d.calibratePending = false;
  d.calibrateStillSinceMs = 0;
  d.calibrateFailCount++;
}

// Sensor (re)detectado: EMA e bias velhos nao valem para o chip
// que acabou de resetar; bias re-aprende no proximo repouso.
static inline void motionResetAfterRedetect(MotionDetector &d) {
  d.emaInit = false;
  d.activityScoreMs = 0;
  d.haveLastTap = false;
  d.tapPeakActive = false;
  d.stillSinceMs = 0;
  d.gyroBiasKnown = false;
  d.gyroBiasX = d.gyroBiasY = d.gyroBiasZ = 0;
  d.biasRestSinceMs = 0;
  d.biasSamples = 0;
}

static inline int motionFire(MotionDetector &d, int eventCode, int bit) {
  d.lastEvent = eventCode;
  d.eventsTotal++;
  if (eventCode == MOTION_EV_MOVED) d.movedCount++;
  if (eventCode == MOTION_EV_FALL) d.fallCount++;
  if (eventCode == MOTION_EV_DOUBLE_TAP) d.doubleTapCount++;
  return bit;
}

// Um passo (200 Hz na placa; simulacao a 100/200 Hz).
static inline int motionStep(MotionDetector &d, const MotionSample &s,
                             uint32_t nowMs) {
  d.baselineChanged = false;
  d.calibrateFailed = false;
  int fired = 0;
  uint32_t dtMs = d.lastStepMs ? (nowMs - d.lastStepMs) : 10;
  if (dtMs > 100) dtMs = 100;  // pausa (mutex/display) nao vira score
  d.lastStepMs = nowMs;

  if (!d.emaInit) {
    d.emaX = s.ax; d.emaY = s.ay; d.emaZ = s.az;
    d.emaInit = true;
    for (int i = 0; i < 4; i++) {
      d.histX[i] = s.ax; d.histY[i] = s.ay; d.histZ[i] = s.az;
      d.histMs[i] = nowMs;
    }
    d.lastHistMs = nowMs;
  }
  // Desvio dinamico: distancia da orientacao lenta (EMA anterior).
  float dyn = motionVecMag(s.ax - d.emaX, s.ay - d.emaY, s.az - d.emaZ);
  float mag = motionVecMag(s.ax, s.ay, s.az);

  // --- bias do giroscopio (offset de repouso) ---
  // So aprende com o acelerometro em repouso (desvio <0,04 g e
  // |a| ~1 g): movimento real quebra uma das duas condicoes.
  bool accelRest = dyn < 0.04f && fabsf(mag - 1.0f) < 0.06f;
  if (accelRest) {
    if (d.biasRestSinceMs == 0) {
      d.biasRestSinceMs = nowMs;
      d.biasSamples = 0;
      d.biasSumX = d.biasSumY = d.biasSumZ = 0;
      d.biasSumSqX = d.biasSumSqY = d.biasSumSqZ = 0;
    }
    d.biasSamples++;
    d.biasSumX += s.gx; d.biasSumY += s.gy; d.biasSumZ += s.gz;
    d.biasSumSqX += s.gx * s.gx;
    d.biasSumSqY += s.gy * s.gy;
    d.biasSumSqZ += s.gz * s.gz;
    if (!d.gyroBiasKnown && nowMs - d.biasRestSinceMs >= 1000 &&
        d.biasSamples >= 50) {
      float n = (float)d.biasSamples;
      float mx = d.biasSumX / n, my = d.biasSumY / n, mz = d.biasSumZ / n;
      float vx = d.biasSumSqX / n - mx * mx;
      float vy = d.biasSumSqY / n - my * my;
      float vz = d.biasSumSqZ / n - mz * mz;
      // Gyro estavel e dentro do plausivel p/ bias: giro real
      // grande ou variavel nao vira offset.
      if (motionVecMag(mx, my, mz) <= 45.0f && vx <= 16.0f &&
          vy <= 16.0f && vz <= 16.0f) {
        d.gyroBiasX = mx; d.gyroBiasY = my; d.gyroBiasZ = mz;
        d.gyroBiasKnown = true;
      }
      d.biasRestSinceMs = nowMs;  // janela consumida: recomeca
      d.biasSamples = 0;
      d.biasSumX = d.biasSumY = d.biasSumZ = 0;
      d.biasSumSqX = d.biasSumSqY = d.biasSumSqZ = 0;
    } else if (d.gyroBiasKnown && nowMs - d.biasRestSinceMs >= 500) {
      // Acompanhamento lento da deriva, so em repouso sustentado
      // e com corrigido pequeno (senao e giro de verdade).
      float cx = s.gx - d.gyroBiasX, cy = s.gy - d.gyroBiasY,
            cz = s.gz - d.gyroBiasZ;
      if (motionVecMag(cx, cy, cz) < 15.0f &&
          motionVecMag(s.gx, s.gy, s.gz) <= 45.0f) {
        d.gyroBiasX += 0.01f * cx;
        d.gyroBiasY += 0.01f * cy;
        d.gyroBiasZ += 0.01f * cz;
      }
    }
  } else {
    d.biasRestSinceMs = 0;
    d.biasSamples = 0;
  }
  d.corrGx = s.gx - d.gyroBiasX;
  d.corrGy = s.gy - d.gyroBiasY;
  d.corrGz = s.gz - d.gyroBiasZ;
  float gyro = motionVecMag(d.corrGx, d.corrGy, d.corrGz);
  // EMA com constante ~125 ms independente da taxa (100 Hz na
  // simulacao, 200 Hz na placa desde a v1.8.3).
  const float alpha = (float)dtMs / ((float)dtMs + 125.0f);
  d.emaX += alpha * (s.ax - d.emaX);
  d.emaY += alpha * (s.ay - d.emaY);
  d.emaZ += alpha * (s.az - d.emaZ);

  if (dyn >= d.dynPeakRecent || nowMs - d.dynPeakRecentMs > 500) {
    d.dynPeakRecent = dyn;
    d.dynPeakRecentMs = nowMs;
  }
  if (nowMs - d.lastHistMs >= 100) {
    d.lastHistMs = nowMs;
    d.histIdx = (d.histIdx + 1) & 3;
    d.histX[d.histIdx] = d.emaX; d.histY[d.histIdx] = d.emaY;
    d.histZ[d.histIdx] = d.emaZ; d.histMs[d.histIdx] = nowMs;
  }
  // Tilt: vs baseline; sem baseline, vs eixo Z do sensor
  // (motion_baseline_ok=false avisa que ainda nao e referencia).
  d.tiltDeg = d.baselineOk
      ? motionAngleDeg(d.emaX, d.emaY, d.emaZ, d.baseX, d.baseY, d.baseZ)
      : motionAngleDeg(d.emaX, d.emaY, d.emaZ, 0, 0, 1);

  // --- calibracao (manual pendente ou auto sem baseline) ---
  bool still = gyro < 8.0f && fabsf(mag - 1.0f) < 0.06f && dyn < 0.04f;
  if (still) {
    if (d.stillSinceMs == 0) d.stillSinceMs = nowMs;
  } else {
    d.stillSinceMs = 0;
  }
  if (d.calibratePending) {
    if (still) {
      if (d.calibrateStillSinceMs == 0) d.calibrateStillSinceMs = nowMs;
      else if (nowMs - d.calibrateStillSinceMs >= 1000) {
        d.calibratePending = false;
        motionApplyBaseline(d);
      }
    } else {
      d.calibrateStillSinceMs = 0;
    }
    if (d.calibratePending &&
        (int32_t)(nowMs - d.calibrateDeadlineMs) >= 0) {
      d.calibratePending = false;
      d.calibrateFailed = true;
      d.calibrateFailCount++;  // expirou sem repouso: conta a falha
    }
  } else if (!d.baselineOk && d.stillSinceMs != 0 &&
             nowMs - d.stillSinceMs >= 3000) {
    motionApplyBaseline(d);  // auto: so sem baseline salvo
  }

  // --- queda ---
  if (mag < 0.35f) {
    if (!d.inFreefall) { d.inFreefall = true; d.freefallStartMs = nowMs; }
    if (nowMs - d.freefallStartMs >= 60) d.freefallArmed = true;
  } else if (d.inFreefall) {
    d.inFreefall = false;
    d.freefallEndMs = nowMs;
  }
  bool fallNow = false;
  if (d.freefallArmed && (mag > 1.8f || dyn > 1.2f) &&
      nowMs - d.freefallEndMs <= 500) {
    fallNow = true;
  }
  if (d.freefallArmed && !d.inFreefall && nowMs - d.freefallEndMs > 500) {
    d.freefallArmed = false;  // queda livre sem impacto: nao conta
  }
  int oldIdx = (d.histIdx + 1) & 3;  // ~300 ms atras
  float swingDeg = motionAngleDeg(d.emaX, d.emaY, d.emaZ,
                                  d.histX[oldIdx], d.histY[oldIdx],
                                  d.histZ[oldIdx]);
  if (!fallNow && swingDeg > 35.0f && d.dynPeakRecent > 0.4f &&
      nowMs - d.histMs[oldIdx] >= 200) {
    fallNow = true;  // mudanca brusca de orientacao
  }
  if (fallNow && (d.lastFallMs == 0 || nowMs - d.lastFallMs >= 5000)) {
    d.lastFallMs = nowMs;
    d.fallUntilMs = nowMs + 10000;
    d.freefallArmed = false;
    d.haveLastTap = false; d.tapPeakActive = false;
    d.activityScoreMs = 0;
    fired |= motionFire(d, MOTION_EV_FALL, MOTION_BIT_FALL);
  }

  // --- inclinacao sustentada (so com baseline de verdade) ---
  if (d.baselineOk && nowMs >= d.fallUntilMs) {
    if (!d.tiltedActive) {
      if (d.tiltDeg > 20.0f) {
        if (d.tiltAboveSinceMs == 0) d.tiltAboveSinceMs = nowMs;
        else if (nowMs - d.tiltAboveSinceMs >= 1000) {
          d.tiltedActive = true;
          d.tiltAboveSinceMs = 0;
          fired |= motionFire(d, MOTION_EV_TILTED, MOTION_BIT_TILTED);
        }
      } else {
        d.tiltAboveSinceMs = 0;
      }
    } else {
      if (d.tiltDeg < 12.0f) {
        if (d.tiltBelowSinceMs == 0) d.tiltBelowSinceMs = nowMs;
        else if (nowMs - d.tiltBelowSinceMs >= 1000) {
          d.tiltedActive = false;
          d.tiltBelowSinceMs = 0;
        }
      } else {
        d.tiltBelowSinceMs = 0;
      }
    }
  }

  // --- mexida: score de atividade sustentada ---
  // Sem bias conhecido, gyro sozinho nao e mexida (offset de
  // repouso pode passar de 25 graus/s); desvio de aceleracao e.
  bool activity = dyn > 0.12f || (d.gyroBiasKnown && gyro > 25.0f);
  if (activity) d.activityScoreMs += (float)dtMs;
  else d.activityScoreMs -= 2.0f * (float)dtMs;
  if (d.activityScoreMs < 0) d.activityScoreMs = 0;
  if (d.activityScoreMs > 1000) d.activityScoreMs = 1000;
  if (d.activityScoreMs < 50) d.movedEpisodeCounted = false;
  if (!d.movedEpisodeCounted && !d.tiltedActive &&
      nowMs >= d.fallUntilMs && d.activityScoreMs >= 350 &&
      (d.lastMovedEventMs == 0 || nowMs - d.lastMovedEventMs >= 5000)) {
    d.movedEpisodeCounted = true;
    d.lastMovedEventMs = nowMs;
    fired |= motionFire(d, MOTION_EV_MOVED, MOTION_BIT_MOVED);
  }

  // --- toques (dois toques acordam o OLED; um so, nao) ---
  // Amplitude/pausa do toque sao medidas contra o vetor da
  // baseline (gravidade em repouso; sem baseline, eixo Z), nao
  // contra a EMA: a cauda da EMA esconderia a pausa apos um
  // toque forte e comeria o limiar de um toque fraco repetido.
  float devX = s.ax - (d.baselineOk ? d.baseX : 0.0f);
  float devY = s.ay - (d.baselineOk ? d.baseY : 0.0f);
  float devZ = s.az - (d.baselineOk ? d.baseZ : 1.0f);
  float devBase = motionVecMag(devX, devY, devZ);
  // Jerk: variacao do vetor de aceleracao por segundo. Toque
  // curto achatado pelo DLPF ainda sobe depressa; balanco
  // lento nao. dt real (200 Hz placa / 100 Hz simulacao).
  float jerk = 0;
  if (d.prevInit && dtMs > 0 && devBase > d.prevDevBase) {
    // So jerk de SUBIDA: a queda brusca no fim de uma rampa
    // lenta nao e impulso de toque.
    jerk = motionVecMag(s.ax - d.prevAx, s.ay - d.prevAy,
                        s.az - d.prevAz) * 1000.0f / (float)dtMs;
  }
  d.prevDevBase = devBase;
  d.prevAx = s.ax; d.prevAy = s.ay; d.prevAz = s.az;
  d.prevInit = true;
  if (devBase < TAP_QUIET_DEV_G) {
    if (d.lowQuietSinceMs == 0) d.lowQuietSinceMs = nowMs;
    else if (d.haveLastTap && nowMs - d.lowQuietSinceMs >= TAP_QUIET_MS) {
      d.quietBetweenTaps = true;  // pausa real entre os picos
      d.sustainedQuietBetween = true;
    }
  } else {
    d.lowQuietSinceMs = 0;
  }
  // Vale relativo pos-1o-toque (v1.8.4): basta o desvio mergulhar
  // abaixo de 45% da amplitude do 1o pico por 10 ms -- sobre o
  // ringing isso acontece a cada ciclo, mesmo sem quietude
  // absoluta. Quem separa vale-de-ringing de 2o toque real sao
  // as travas de direcao/jerk/amplitude na resolucao.
  if (d.haveLastTap) {
    float valleyDev = TAP_VALLEY_FRAC * d.lastTapAmp;
    if (valleyDev < TAP_QUIET_DEV_G) valleyDev = TAP_QUIET_DEV_G;
    if (devBase < valleyDev) {
      if (d.valleySinceMs == 0) d.valleySinceMs = nowMs;
      else if (nowMs - d.valleySinceMs >= TAP_VALLEY_MS)
        d.quietBetweenTaps = true;
    } else {
      d.valleySinceMs = 0;
    }
  }
  // Faixa intermediaria sustentada = rampa lenta (ver constantes).
  if (devBase >= TAP_MID_DEV_G && devBase <= TAP_MIN_DEV_G) {
    if (d.midSinceMs == 0) d.midSinceMs = nowMs;
  } else if (devBase < TAP_MID_DEV_G) {
    d.midSinceMs = 0;
  }
  bool tapBlocked = nowMs < d.doubleTapRefractoryUntilMs ||
                    nowMs < d.fallUntilMs;
  auto tapLog = [&](int reason, float amp, float pkJerk,
                    uint32_t durationMs, uint32_t intervalMs) {
    if (amp < TAP_LOG_MIN_G) return;
    d.tapLogSeq++;
    d.tapLogReason = reason;
    d.tapLogAmp = amp;
    d.tapLogJerk = pkJerk;
    d.tapLogDurationMs = durationMs;
    d.tapLogIntervalMs = intervalMs;
  };
  if (!d.tapPeakActive && devBase > TAP_MIN_DEV_G && !tapBlocked) {
    d.tapPeakActive = true;
    d.subPeakActive = false;  // virou candidato de verdade
    d.tapInvalidReason = TAP_LOG_NONE;
    if (devBase > TAP_MAX_DEV_G) d.tapInvalidReason = TAP_LOG_STRONG;
    else if (gyro > 160.0f) d.tapInvalidReason = TAP_LOG_GYRO;
    else if (d.baselineOk && d.tiltDeg > 25.0f)
      d.tapInvalidReason = TAP_LOG_TILT;
    else if (d.midSinceMs != 0 &&
             nowMs - d.midSinceMs > TAP_MAX_MID_MS)
      d.tapInvalidReason = TAP_LOG_SLOW_RISE;
    d.tapPeakStartMs = nowMs;
    d.tapPeakMs = nowMs;
    d.tapPeakAmp = devBase;
    d.tapPeakJerk = jerk;
    d.tapDirX = devX / devBase; d.tapDirY = devY / devBase;
    d.tapDirZ = devZ / devBase;
    d.tapEndSinceMs = 0;
  } else if (d.tapPeakActive) {
    if (jerk > d.tapPeakJerk) d.tapPeakJerk = jerk;
    if (devBase > d.tapPeakAmp) {
      d.tapPeakAmp = devBase; d.tapPeakMs = nowMs;
      d.tapDirX = devX / devBase; d.tapDirY = devY / devBase;
      d.tapDirZ = devZ / devBase;
    }
    if (d.tapInvalidReason == TAP_LOG_NONE) {
      if (devBase > TAP_MAX_DEV_G) d.tapInvalidReason = TAP_LOG_STRONG;
      else if (gyro > 220.0f) d.tapInvalidReason = TAP_LOG_GYRO;
    }
    float endDev = TAP_END_FRAC * d.tapPeakAmp;
    if (endDev < TAP_END_MIN_G) endDev = TAP_END_MIN_G;
    bool peakDone = false;
    if (devBase < endDev) {
      if (d.tapEndSinceMs == 0) d.tapEndSinceMs = nowMs;
      if (nowMs - d.tapEndSinceMs >= TAP_END_MS) peakDone = true;
    } else {
      d.tapEndSinceMs = 0;
    }
    // Fecha pelo pico, nao pela cauda (v1.8.4): 200 ms apos o
    // pico com desvio ja em queda, o candidato resolve com a
    // amplitude/jerk do pico; o ringing restante vira cauda
    // ignorada (trava de ringing), nao duracao rejeitada.
    if (nowMs - d.tapPeakMs >= TAP_CLOSE_AFTER_PEAK_MS &&
        devBase < TAP_CLOSE_FALL_FRAC * d.tapPeakAmp)
      peakDone = true;
    if (nowMs - d.tapPeakStartMs > 700) peakDone = true;  // nao e toque
    if (peakDone) {
      d.tapPeakActive = false;
      uint32_t duration = nowMs - d.tapPeakStartMs;
      uint32_t interval = d.haveLastTap ? d.tapPeakMs - d.lastTapMs : 0;
      int reason = d.tapInvalidReason;
      if (reason == TAP_LOG_NONE && duration > TAP_MAX_DURATION_MS)
        reason = TAP_LOG_DURATION;
      if (reason == TAP_LOG_NONE && d.tapPeakJerk < TAP_MIN_JERK_GPS)
        reason = TAP_LOG_LOW_JERK;
      // Cauda do 1o toque (v1.8.4): pico bem mais fraco com jerk
      // modesto e sem quietude sustentada e ringing, nao 2o
      // toque nem novo 1o: ignora sem apagar a sequencia, para
      // o toque real que vem depois ainda fechar o par.
      // Impulso de verdade sobre a cauda: jerk alto E subida
      // muito mais rapida que qualquer oscilacao (jerk/amplitude
      // >= 150/s; seno de ate 15 Hz fica em 2*pi*f <= 94/s e
      // degrau de simulacao a 100 Hz fica em 100/s).
      // E ele que fecha o par mesmo se um pico forte de ringing
      // em direcao oposta tiver virado o "1o toque" no meio --
      // o toque real de Paulo: 0,38 g com jerk de 169 g/s.
      bool impulseOnTail = d.tapPeakJerk >= 25.0f &&
          d.tapPeakJerk >= 150.0f * d.tapPeakAmp;
      // Sem subida de toque (jerk/amplitude < 95/s; ringing
      // fica em ~2*pi*f da cauda), candidato bem mais fraco e
      // cauda mesmo depois de a cauda decair e gerar quietude
      // sustentada: o pico residual seguinte nao fecha o par.
      bool ringingTail = d.haveLastTap &&
          (reason == TAP_LOG_NONE || reason == TAP_LOG_LOW_JERK ||
           reason == TAP_LOG_DURATION || reason == TAP_LOG_SLOW_RISE) &&
          d.tapPeakAmp < TAP_RINGING_AMP_FRAC * d.lastTapAmp &&
          !impulseOnTail && d.tapPeakJerk < 95.0f * d.tapPeakAmp;
      if (ringingTail) {
        tapLog(TAP_LOG_RINGING, d.tapPeakAmp, d.tapPeakJerk,
               duration, interval);
      } else if (reason != TAP_LOG_NONE) {
        tapLog(reason, d.tapPeakAmp, d.tapPeakJerk, duration, interval);
        d.haveLastTap = false;  // pico invalido quebra a sequencia
        d.quietBetweenTaps = false;
        d.sustainedQuietBetween = false;
      } else if (d.haveLastTap && interval >= TAP_MIN_INTERVAL_MS &&
                 interval <= TAP_MAX_INTERVAL_MS &&
                 d.quietBetweenTaps &&
                 ((d.tapDirX * d.lastTapDirX + d.tapDirY * d.lastTapDirY +
                   d.tapDirZ * d.lastTapDirZ) > TAP_MIN_DIR_DOT ||
                  impulseOnTail)) {
        tapLog(TAP_LOG_DOUBLE, d.tapPeakAmp, d.tapPeakJerk, duration,
               interval);
        d.haveLastTap = false;
        d.quietBetweenTaps = false;
        d.sustainedQuietBetween = false;
        d.doubleTapRefractoryUntilMs = nowMs + 800;
        fired |= motionFire(d, MOTION_EV_DOUBLE_TAP,
                            MOTION_BIT_DOUBLE_TAP);
      } else {
        // Candidato bom que nao fechou o par vira o novo 1o
        // toque; o motivo diz por que nao fechou (se havia par).
        int why = TAP_LOG_FIRST;
        if (d.haveLastTap) {
          float dot = d.tapDirX * d.lastTapDirX +
                      d.tapDirY * d.lastTapDirY +
                      d.tapDirZ * d.lastTapDirZ;
          if (interval < TAP_MIN_INTERVAL_MS ||
              interval > TAP_MAX_INTERVAL_MS) why = TAP_LOG_INTERVAL;
          else if (!d.quietBetweenTaps) why = TAP_LOG_NO_QUIET;
          else if (dot <= TAP_MIN_DIR_DOT) why = TAP_LOG_DIRECTION;
        }
        tapLog(why, d.tapPeakAmp, d.tapPeakJerk, duration, interval);
        d.haveLastTap = true;
        d.lastTapMs = d.tapPeakMs;
        d.lastTapAmp = d.tapPeakAmp;
        d.lowQuietSinceMs = 0;  // pausa conta so apos o 1o pico
        d.valleySinceMs = 0;
        d.sustainedQuietBetween = false;
        d.lastTapDirX = d.tapDirX; d.lastTapDirY = d.tapDirY;
        d.lastTapDirZ = d.tapDirZ;
        d.quietBetweenTaps = false;
      }
    }
  }
  // Pico sub-limiar (>=0,08 g sem cruzar 0,11 g, ou bloqueado
  // pelo refratario/queda): so log, para o teste fisico mostrar
  // o toque que quase entrou. Nao vira candidato.
  if (!d.tapPeakActive && devBase >= TAP_LOG_MIN_G &&
      (devBase <= TAP_MIN_DEV_G || tapBlocked)) {
    if (!d.subPeakActive) {
      d.subPeakActive = true;
      d.subBlocked = tapBlocked && devBase > TAP_MIN_DEV_G;
      d.subPeakAmp = devBase;
      d.subPeakJerk = jerk;
      d.subPeakStartMs = nowMs;
    } else {
      if (devBase > d.subPeakAmp) d.subPeakAmp = devBase;
      if (jerk > d.subPeakJerk) d.subPeakJerk = jerk;
      if (tapBlocked && devBase > TAP_MIN_DEV_G) d.subBlocked = true;
    }
  } else if (d.subPeakActive && devBase < TAP_MID_DEV_G) {
    tapLog(d.subBlocked ? TAP_LOG_BLOCKED : TAP_LOG_WEAK,
           d.subPeakAmp, d.subPeakJerk, nowMs - d.subPeakStartMs, 0);
    d.subPeakActive = false;
  }
  // Expira depois da janela (1000 ms) + duracao do 2o pico.
  if (d.haveLastTap && nowMs - d.lastTapMs > TAP_EXPIRY_MS) {
    d.haveLastTap = false;  // toque unico expira sem acordar
    d.quietBetweenTaps = false;
    d.sustainedQuietBetween = false;
  }

  // --- estado publicado (prioridade: queda > inclinada > mexida) ---
  if (nowMs < d.fallUntilMs) d.state = MOTION_FALL;
  else if (d.tiltedActive) d.state = MOTION_TILTED;
  else if (d.activityScoreMs > 120) d.state = MOTION_MOVED;
  else d.state = MOTION_STILL;
  return fired;
}
