// Painel do Clima ESP32 — acompanhamento das leituras do BME280.
//
// O backend assina esp32-clima/state + availability no MQTTY com a
// credencial que o Paulo cola aqui (fica só no servidor). Com a
// v1.5.0 que entrou via OTA (2027-01-01), a placa publica também a
// iluminação ambiente do LDR (light_pct/light_calibrated): cartão
// discreto com o percentual e o selo "sem calibração" enquanto a
// calibração de dois pontos não é válida, botões de calibrar
// escuro/claro (e apagar) pelo mesmo caminho de comando, e a série
// de iluminação no histórico/gráfico/CSV com eixo fixo 0–100%.
// Modo noturno (firmware v1.6.0, pedido do Paulo em 2027-01-01):
// cartão próprio, em destaque, com Automático/Ligado/Desligado
// (night=auto/on/off), modo real e ativo/inativo vindos da placa
// (night_mode/night_active). Em 2027-01-01 o Paulo pediu para
// simplificar: saíram os botões Ligar/Desligar e o status do display
// da estação (o modo noturno substitui essa função no painel) e o
// modo noturno ficou como único controle do cartão. Enquanto a
// placa estiver na v1.5.0, sem esses campos, o cartão diz que
// aguarda a v1.6.0 e os botões ficam desabilitados — nunca um
// estado fingido.
// Movimento (MPU-6050, firmware v1.8.0, pedido do Paulo em
// 2027-01-01 para o teste inicial do sensor no I2C 0x68, INT no
// GPIO5): aba própria ao lado do Clima, com todos os sinais —
// presença do sensor, estado com selo, aceleração x/y/z,
// giroscópio x/y/z, inclinação, baseline, último evento e
// contadores — no mesmo ritmo de atualização do painel e com o
// botão do dono "Recalibrar baseline" (motion=calibrate, confirma
// SÓ pelo motion_baseline_count aumentando — republicação sozinha
// não prova nada; recusa vem pelo motion_calibrate_fail_count).
// Sensor ausente, placa offline, leitura
// velha e firmware antigo sem os campos são ditos com todas as
// letras; sem a v1.8.0 a aba diz que aguarda, sem zeros inventados.
// Casas decimais: regra do Paulo é uma; a aceleração usa duas
// porque a gravidade é 1 g e uma mexida leve fica abaixo de 0,1 g
// (com uma casa o teste inicial não enxergaria a mexida).
// Giroscópio e inclinação ficam com uma casa, como o resto.
// Esta tela pede uma nova leitura no ritmo que o servidor devolve
// (next_retry_ms) e mostra honestamente quando ainda não há leitura,
// quando a placa está offline ou quando o sensor não respondeu.
// Histórico (2026-12-30), duas camadas: 1 leitura amostrada por minuto
// por 30 dias + agregados por hora por 3 anos, gravado em segundo plano
// mesmo com a tela fechada. O seletor mostra 1h/12h/24h/7 dias (o
// Paulo pediu 12h em 2026-12-30; 30 dias/1 ano/3 anos saíram da
// interface a pedido dele; a retenção
// continua) e a janela navega no tempo: arrastar o gráfico (os dados
// e as escalas acompanham o arrasto e param onde soltar), botões de
// voltar/avançar uma janela, teclas ←/→ e botão Agora. Resolução
// escolhível (1 min, 5 min, 15 min, 1 hora — Paulo,
// 2026-12-30), e os buracos ficam visíveis. A resolução agrega de
// verdade e a escala Y acompanha a linha agregada, então trocar a
// resolução muda o desenho e amplia a variação. A linha fica limpa,
// sem faixa sombreada (o Paulo não gostou da "nuvem" de
// mínima–máxima e pediu para tirar em 2026-12-30). Eixos com escala e
// unidade (X de tempo do período, Y da grandeza), marcadores de
// mínima/máxima do período com horário e cursor/toque em qualquer
// período: o quadro abaixo do gráfico mostra sempre a data/hora do
// instante apontado, os valores nele e mínima/média/máxima do dia
// apontado (ou do dia da última leitura, sem cursor) — sem rótulo de
// média da resolução, que o Paulo pediu para tirar.

import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { SafeAreaTopScrim } from "@hatch/space-sdk/client";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import {
  Activity,
  ChevronLeft,
  ChevronRight,
  CloudRainWind,
  Crosshair,
  Download,
  Droplets,
  Gauge,
  KeyRound,
  Minus,
  Moon,
  Move3d,
  Sun,
  Mountain,
  RefreshCw,
  Thermometer,
  TrendingDown,
  TrendingUp,
  Wifi,
  WifiOff,
} from "lucide-react";
import type { Actions } from "../../server/src/actions";
import { api, type ApiResponse } from "./api";

const FIELDS = actionFields<typeof Actions>();

type Status = ApiResponse<typeof api, "getClimateStatus">;
type HistoryPoint = Status["history"][number];
type HistoryData = ApiResponse<typeof api, "getHistory">;
// Só 1h/12h/24h/7 dias na interface (Paulo, 2026-12-30): para ver o
// passado, arrasta-se a janela para trás em vez de alargar a escala.
// A retenção não muda (30 dias minuto a minuto, 3 anos por hora) e a
// ação getHistory continua aceitando os períodos longos.
type Period = "1h" | "12h" | "24h" | "7d";

// Janelas e resoluções do gráfico. A resolução é a mesma em qualquer
// janela (1 min, 5 min, 15 min, 1 hora — Paulo, 2026-12-30; a de
// 1 dia ele pediu para eliminar logo depois, e a de 10 min virou
// 15 min) e trocar de janela
// não mexe nela. Janela recente vem da camada de
// 1 leitura por minuto; janela arrastada para além de 30 dias atrás
// vem dos agregados por hora (o servidor avisa em `source`).
const RESOLUTIONS = [1, 5, 15, 60];

const PERIODS: {
  key: Period;
  label: string;
  windowMs: number;
}[] = [
  { key: "1h", label: "1h", windowMs: 3600000 },
  { key: "12h", label: "12h", windowMs: 43200000 },
  { key: "24h", label: "24h", windowMs: 86400000 },
  { key: "7d", label: "7 dias", windowMs: 604800000 },
];

function bucketLabel(minutes: number): string {
  if (minutes < 60) return `${minutes} min`;
  if (minutes === 60) return "1 hora";
  if (minutes < 1440) return `${minutes / 60} h`;
  if (minutes === 1440) return "1 dia";
  return `${minutes / 1440} dias`;
}

const fmt = (value: number, digits: number) =>
  value.toLocaleString("pt-BR", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });

function relativeLabel(iso: string | null, now: number): string {
  if (!iso) return "sem leitura ainda";
  const diffS = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000));
  if (diffS < 5) return "agora mesmo";
  if (diffS < 60) return `há ${diffS} s`;
  const diffM = Math.floor(diffS / 60);
  if (diffM < 60) return `há ${diffM} min`;
  const diffH = Math.floor(diffM / 60);
  if (diffH < 24) return `há ${diffH} h ${diffM % 60} min`;
  return `em ${new Date(iso).toLocaleString("pt-BR", {
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  })}`;
}

function clockLabel(epochS: number | null): string | null {
  if (!epochS || epochS < 1_000_000_000) return null;
  return new Date(epochS * 1000).toLocaleString("pt-BR", {
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

// Motivo do último reinício (firmware v0.2.0) em português simples;
// valor desconhecido aparece como veio da placa, sem inventar tradução.
function resetReasonLabel(reason: string): string {
  const key = reason.trim().toUpperCase().replace(/^ESP_RST_/, "");
  const labels: Record<string, string> = {
    POWERON: "ligou na energia",
    EXT: "botão de reset",
    SW: "reinício por software",
    SOFTWARE: "reinício por software",
    PANIC: "falha interna (panic)",
    INT_WDT: "watchdog de interrupção",
    TASK_WDT: "watchdog de tarefa",
    WDT: "watchdog",
    DEEPSLEEP: "acordou do sono profundo",
    BROWNOUT: "queda de tensão",
    SDIO: "reset SDIO",
    USB: "reset USB",
    JTAG: "reset JTAG",
    EFUSE: "erro de eFuse",
    POWER_GLITCH: "falha de energia",
    CPU_LOCKUP: "travamento da CPU",
    UNKNOWN: "motivo desconhecido",
  };
  return labels[key] ?? reason;
}

// Campos do OTA e da saúde honesta (firmware v1.3.2+/v1.4.0), em
// português simples na Saúde da placa; valor desconhecido não aparece
// (o servidor já entrega null), sem inventar tradução.
function otaLabel(
  ota: "idle" | "downloading" | "error",
  progress: number | null,
): string {
  if (ota === "downloading") {
    return progress !== null ? `baixando… ${progress}%` : "baixando…";
  }
  if (ota === "error") return "erro na última tentativa";
  return "em espera";
}

function healthLabel(
  health: "healthy" | "ota" | "stale" | "time_unsynced" | "degraded",
): string {
  const labels = {
    healthy: "saudável",
    ota: "atualizando o firmware",
    stale: "leitura velha",
    time_unsynced: "relógio sem sincronizar",
    degraded: "degradada (sensor)",
  } as const;
  return labels[health];
}

function secretsSourceLabel(
  source: "nvs" | "secrets_h" | "none",
): string {
  const labels = {
    nvs: "guardadas na placa (NVS)",
    secrets_h: "compiladas no firmware",
    none: "sem credenciais",
  } as const;
  return labels[source];
}

function readingAgeLabel(ageS: number): string {
  if (ageS < 90) return `${ageS} s`;
  if (ageS < 3600) return `${Math.round(ageS / 60)} min`;
  return `${Math.floor(ageS / 3600)} h ${Math.floor((ageS % 3600) / 60)} min`;
}

function uptimeLabel(uptimeS: number | null): string | null {
  if (uptimeS === null) return null;
  const d = Math.floor(uptimeS / 86400);
  const h = Math.floor((uptimeS % 86400) / 3600);
  const m = Math.floor((uptimeS % 3600) / 60);
  if (d > 0) return `${d} d ${h} h`;
  if (h > 0) return `${h} h ${m} min`;
  return `${m} min ${uptimeS % 60} s`;
}

// Ponto de orvalho (Magnus), calculado da temperatura e umidade lidas.
function dewPointC(temperatureC: number, humidityPct: number): number {
  const a = 17.27;
  const b = 237.7;
  const alpha =
    (a * temperatureC) / (b + temperatureC) + Math.log(humidityPct / 100);
  return (b * alpha) / (a - alpha);
}

// Variação na última hora, só quando o histórico cobre tempo suficiente.
function hourDelta(
  history: HistoryPoint[],
  pick: (p: HistoryPoint) => number,
): number | null {
  if (history.length < 2) return null;
  const last = history[history.length - 1];
  if (!last) return null;
  const lastT = new Date(last.received_at).getTime();
  const target = lastT - 60 * 60 * 1000;
  let ref: HistoryPoint | null = null;
  for (const point of history) {
    const t = new Date(point.received_at).getTime();
    if (t <= target) ref = point;
    else break;
  }
  if (!ref) {
    const first = history[0];
    if (!first) return null;
    // Sem uma hora de histórico: só mostra se já cobre 15+ minutos,
    // e o rótulo diz o período real.
    if (lastT - new Date(first.received_at).getTime() < 15 * 60 * 1000) {
      return null;
    }
    ref = first;
  }
  return pick(last) - pick(ref);
}

type Metric = "temperatureC" | "humidityPct" | "pressureHpa" | "lightPct";

const METRICS: Record<
  Metric,
  { label: string; unit: string; digits: number; color: string }
> = {
  temperatureC: { label: "Temperatura", unit: "°C", digits: 1, color: "var(--temp)" },
  humidityPct: { label: "Umidade", unit: "%", digits: 1, color: "var(--hum)" },
  pressureHpa: { label: "Pressão", unit: "hPa", digits: 1, color: "var(--press)" },
  lightPct: { label: "Iluminação", unit: "%", digits: 1, color: "var(--light)" },
};

type DailyExtreme = HistoryData["daily"][number];

// Dia do calendário do Paulo (America/Sao_Paulo) para um instante,
// no mesmo formato YYYY-MM-DD que o servidor usa nos extremos diários.
const saoPauloDateFormat = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Sao_Paulo",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

function dailyDateLabel(dateKey: string): string {
  // Meio-dia UTC evita qualquer virada de dia ao formatar a data pura.
  const label = new Date(`${dateKey}T12:00:00Z`).toLocaleDateString("pt-BR", {
    weekday: "long",
    day: "2-digit",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });
  return label.charAt(0).toUpperCase() + label.slice(1);
}

// Eixos e cursor no fuso do Paulo (America/Sao_Paulo), independente do
// fuso do aparelho que abrir o painel.
const SP_TZ = "America/Sao_Paulo";
const spPartsFormat = new Intl.DateTimeFormat("en-US", {
  timeZone: SP_TZ,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

function spParts(ms: number): { y: number; m: number; d: number } {
  const parts: Record<string, number> = {};
  for (const part of spPartsFormat.formatToParts(new Date(ms))) {
    if (part.type !== "literal") parts[part.type] = Number(part.value);
  }
  return { y: parts.year ?? 1970, m: parts.month ?? 1, d: parts.day ?? 1 };
}

// Instante UTC da meia-noite de São Paulo na data dada.
function spMidnightMs(y: number, m: number, d: number): number {
  const guess = Date.UTC(y, m - 1, d);
  const offsetAt = (ms: number): number => {
    const parts: Record<string, number> = {};
    for (const part of spPartsFormat.formatToParts(new Date(ms))) {
      if (part.type !== "literal") parts[part.type] = Number(part.value);
    }
    const asUtc = Date.UTC(
      parts.year ?? y,
      (parts.month ?? m) - 1,
      parts.day ?? d,
      parts.hour ?? 0,
      parts.minute ?? 0,
      parts.second ?? 0,
    );
    return asUtc - ms;
  };
  const first = guess - offsetAt(guess);
  return guess - offsetAt(first);
}

// Rótulos do eixo X conforme a janela: hora em 1h/12h/24h, dia em
// 7 dias
// — sempre alinhados ao relógio de São Paulo (meia-noite), não a
// frações arbitrárias, também numa janela arrastada para o passado.
function xTicks(
  period: Period,
  startMs: number,
  endMs: number,
): { t: number; label: string }[] {
  const ticks: { t: number; label: string }[] = [];
  const timeLabel = (t: number) =>
    new Date(t).toLocaleTimeString("pt-BR", {
      hour: "2-digit",
      minute: "2-digit",
      timeZone: SP_TZ,
    });
  const dateLabel = (t: number) =>
    new Date(t).toLocaleDateString("pt-BR", {
      day: "2-digit",
      month: "2-digit",
      timeZone: SP_TZ,
    });
  const push = (t: number, label: string) => {
    if (t >= startMs && t <= endMs) ticks.push({ t, label });
  };
  if (period === "1h") {
    const step = 15 * 60000;
    for (let t = Math.ceil(startMs / step) * step; t <= endMs; t += step) {
      push(t, timeLabel(t));
    }
  } else if (period === "12h" || period === "24h") {
    // 12h: marca de 3 em 3 horas; 24h: de 6 em 6 — alinhadas à
    // meia-noite de São Paulo nos dois casos.
    const stepH = period === "12h" ? 3 : 6;
    const { y, m, d } = spParts(startMs);
    const midnight = spMidnightMs(y, m, d);
    for (let k = 0; k <= 48 / stepH; k++) {
      const t = midnight + k * stepH * 3600000;
      push(t, timeLabel(t));
    }
  } else {
    const { y, m, d } = spParts(startMs);
    for (let k = 0; k <= 9; k++) {
      const t = spMidnightMs(y, m, d + k);
      if (t > endMs) break;
      push(t, dateLabel(t));
    }
  }
  return ticks;
}

// Intervalo da janela exibida, dito com todas as letras acima do
// gráfico (horário de São Paulo): mesmo dia vira "30/12/2026 ·
// 07:22 – 08:22"; dias diferentes mostram data e hora dos dois lados.
function windowLabel(startMs: number, endMs: number): string {
  const dateOf = (ms: number) =>
    new Date(ms).toLocaleDateString("pt-BR", {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      timeZone: SP_TZ,
    });
  const timeOf = (ms: number) =>
    new Date(ms).toLocaleTimeString("pt-BR", {
      hour: "2-digit",
      minute: "2-digit",
      timeZone: SP_TZ,
    });
  if (dateOf(startMs) === dateOf(endMs)) {
    return `${dateOf(startMs)} · ${timeOf(startMs)} – ${timeOf(endMs)}`;
  }
  return `${dateOf(startMs)} ${timeOf(startMs)} – ${dateOf(endMs)} ${timeOf(endMs)}`;
}

// Escala Y "redonda" (passos 1/2/2,5/5 × potência de 10), com cerca de
// 4 marcas, cobrindo a linha e os extremos reais do período.
function niceScale(
  lo: number,
  hi: number,
  metric: Metric,
): { domainLo: number; domainHi: number; ticks: number[]; decimals: number } {
  let span = hi - lo;
  if (span <= 0) {
    const pad = metric === "humidityPct" || metric === "lightPct" ? 5 : 0.5;
    lo -= pad;
    hi += pad;
    span = hi - lo;
  }
  const rawStep = span / 4;
  const mag = 10 ** Math.floor(Math.log10(rawStep));
  const norm = rawStep / mag;
  // Uma casa decimal em todo o sistema (decisão do Paulo, 2026-12-30):
  // o passo do eixo nunca é menor que 0,1, senão marcas vizinhas
  // arredondariam para o mesmo rótulo. O valor bruto continua guardado
  // sem arredondar no histórico — só a exibição tem uma casa.
  const step = Math.max(
    0.1,
    // Sem passo de 0,25: com uma casa decimal os rótulos sairiam
    // 39,8 / 40,0 / 40,3 — espaçados de forma desigual no papel.
    (norm <= 1
      ? 1
      : norm <= 2
        ? 2
        : norm <= 2.5
          ? mag < 1
            ? 2
            : 2.5
          : norm <= 5
            ? 5
            : 10) * mag,
  );
  let domainLo = Math.floor(lo / step) * step;
  let domainHi = Math.ceil(hi / step) * step;
  if (domainHi <= domainLo) domainHi = domainLo + step;
  if (metric === "humidityPct" || metric === "lightPct") {
    domainLo = Math.max(0, domainLo);
    domainHi = Math.min(100, domainHi);
    if (domainHi <= domainLo) domainHi = Math.min(100, domainLo + step);
  }
  const ticks: number[] = [];
  for (let v = domainLo; v <= domainHi + step / 1000; v += step) {
    ticks.push(Math.round(v / step) * step);
  }
  const decimals = 1;
  return { domainLo, domainHi, ticks, decimals };
}

function instantLabel(ms: number, bucketMinutes: number): string {
  const date = new Date(ms).toLocaleDateString("pt-BR", {
    day: "2-digit",
    month: "2-digit",
    year: bucketMinutes >= 1440 ? "numeric" : undefined,
    timeZone: SP_TZ,
  });
  if (bucketMinutes >= 1440) return date;
  const time = new Date(ms).toLocaleTimeString("pt-BR", {
    hour: "2-digit",
    minute: "2-digit",
    timeZone: SP_TZ,
  });
  return `${date} às ${time}`;
}

// Mínima/média/máxima do dia (fuso America/Sao_Paulo, dos agregados
// por hora): a única média do quadro abaixo do gráfico, como o Paulo
// pediu. Dia sem leitura gravada diz isso, sem inventar número.
function DailyStats({
  day,
  dateKey,
}: {
  day: DailyExtreme | null;
  dateKey: string;
}) {
  return (
    <>
      <p className="text-sm font-semibold">
        {dailyDateLabel(dateKey)}
        {day?.partial && (
          <span className="font-normal text-[var(--dim)]">
            {" "}
            · dia em andamento, até agora
          </span>
        )}
      </p>
      {day ? (
        <>
          <div className="mt-2 grid grid-cols-2 gap-2 min-[480px]:grid-cols-4">
            {(Object.keys(METRICS) as Metric[]).map((key) => {
              const m = METRICS[key];
              const stats = day[key];
              return (
                <div key={key}>
                  <p
                    className="text-xs font-semibold uppercase tracking-wide"
                    style={{ color: m.color }}
                  >
                    {m.label}
                  </p>
                  <p className="num mt-0.5 whitespace-nowrap text-[10px] leading-relaxed sm:text-[11px]">
                    mín{" "}
                    {stats.min !== null
                      ? `${fmt(stats.min, m.digits)} ${m.unit}`
                      : "—"}
                    <br />
                    média{" "}
                    {stats.avg !== null
                      ? `${fmt(stats.avg, m.digits)} ${m.unit}`
                      : "—"}
                    <br />
                    máx{" "}
                    {stats.max !== null
                      ? `${fmt(stats.max, m.digits)} ${m.unit}`
                      : "—"}
                  </p>
                </div>
              );
            })}
          </div>
          <p className="mt-2 text-xs text-[var(--dim)]">
            {day.hours} {day.hours === 1 ? "hora" : "horas"} com leitura ·{" "}
            {day.samples.toLocaleString("pt-BR")}{" "}
            {day.samples === 1 ? "leitura" : "leituras"} no dia
          </p>
        </>
      ) : (
        <p className="mt-1 text-xs text-[var(--dim)]">
          Sem leitura gravada neste dia.
        </p>
      )}
    </>
  );
}

// Gráfico do histórico com eixos de verdade (Paulo, 2026-12-30):
// eixo X de tempo da janela inteira, eixo Y com escala numérica e a
// unidade da grandeza, linha limpa sem faixa sombreada, marcadores da
// mínima e da máxima da janela com horário, e cursor/toque em
// qualquer janela — o quadro abaixo mostra a data/hora do instante
// apontado, os valores naquele instante e mínima/média/máxima do dia
// apontado. Buraco continua buraco: apontar um buraco diz que não há
// leitura ali, sem inventar valor.
//
// Navegação no tempo sem brigar com a inspeção: passar o mouse (sem
// apertar) ou tocar inspeciona; arrastar — mouse ou dedo, além de
// ~6px — puxa a janela para trás/frente. Durante o arrasto os dados
// do trecho de destino já vão chegando do servidor (onPanPreview, com
// ritmo limitado no pai) e as escalas X e Y se ajustam ao trecho
// visível na hora; soltar para exatamente na posição largada
// (onPanEnd com o fim exato da janela), sem salto enquanto a última
// busca termina.
function TrendChart({
  data,
  metric,
  period,
  minEndMs,
  onPanPreview,
  onPanEnd,
}: {
  data: HistoryData;
  metric: Metric;
  period: Period;
  // Fim mais antigo que a janela pode ter (início na primeira leitura
  // gravada); null quando ainda não há leitura nenhuma.
  minEndMs: number | null;
  onPanPreview: (targetEndMs: number) => void;
  onPanEnd: (targetEndMs: number | null) => void;
}) {
  const meta = METRICS[metric];
  const bucketMs = data.bucketMinutes * 60000;
  const pickKey = `${period}-${data.bucketMinutes}-${data.windowStart}-${data.windowEnd}`;
  const [picked, setPicked] = useState<{ key: string; t: number } | null>(
    null,
  );
  const points = useMemo(
    () =>
      data.points.map((p) => ({
        t: new Date(p.t).getTime(),
        temperatureC: p.temperatureC,
        humidityPct: p.humidityPct,
        pressureHpa: p.pressureHpa,
        lightPct: p.lightPct,
      })),
    [data.points],
  );
  const startMs = new Date(data.windowStart).getTime();
  const endMs = new Date(data.windowEnd).getTime();
  const windowMs = endMs - startMs;
  const extremes = data.extremes[metric];

  // Janela efetiva: onde o dedo está agora (arrasto), onde ele largou
  // (settled, até os dados finais chegarem) ou a janela dos dados.
  // Os pontos desenhados são os da última busca, deslocados pelo
  // resíduo entre a janela efetiva e a janela dos dados — conforme
  // as buscas do arrasto chegam, o resíduo encolhe até zero e a
  // linha nunca salta.
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    width: number;
    dx: number;
    moved: boolean;
    startEndMs: number;
    windowMs: number;
  } | null>(null);
  const [dragTargetEndMs, setDragTargetEndMs] = useState<number | null>(null);
  const [settledTarget, setSettledTarget] = useState<{
    targetEndMs: number;
    dataEndAtRelease: number;
  } | null>(null);
  const dragging = dragTargetEndMs !== null;
  const effectiveEndMs =
    dragTargetEndMs ?? settledTarget?.targetEndMs ?? endMs;
  const effectiveStartMs = effectiveEndMs - windowMs;
  const translatePx = (-(effectiveEndMs - endMs) / windowMs) * 320;

  // Dados finais chegaram (a janela dos dados mudou desde o soltar):
  // o resíduo já é ~zero e o settled pode sair. Trocar de janela ou
  // resolução também limpa, para não deslocar a janela nova.
  useEffect(() => {
    if (settledTarget && endMs !== settledTarget.dataEndAtRelease) {
      setSettledTarget(null);
    }
  }, [endMs, settledTarget]);
  useEffect(() => {
    setSettledTarget(null);
  }, [period, data.bucketMinutes]);

  // Escala Y só da linha agregada na resolução escolhida, e só do
  // trecho visível na janela efetiva: resolução mais grossa suaviza
  // e estreita a faixa, e arrastar para um trecho mais calmo ou mais
  // agitado amplia/encolhe a escala na hora (era a queixa do Paulo —
  // a resolução não ampliava o gráfico; agora o arrasto também
  // ajusta). Os extremos brutos da janela continuam ditos em texto
  // abaixo. Sem ponto visível (buraco, ou busca do arrasto ainda a
  // caminho), a escala fica na última conhecida em vez de inventar.
  const lastScaleRef = useRef<ReturnType<typeof niceScale> | null>(null);
  const scale = useMemo(() => {
    // Iluminação tem eixo fixo 0–100%: a escala não amplia nem
    // encolhe com o trecho, para o percentual ser comparável de
    // relance entre janelas e resoluções.
    if (metric === "lightPct") {
      return {
        domainLo: 0,
        domainHi: 100,
        ticks: [0, 20, 40, 60, 80, 100],
        decimals: 1,
      };
    }
    const visible = points
      .filter((p) => p.t >= effectiveStartMs && p.t <= effectiveEndMs)
      .map((p) => p[metric])
      .filter((v): v is number => v !== null);
    const values =
      visible.length > 0
        ? visible
        : points
            .map((p) => p[metric])
            .filter((v): v is number => v !== null);
    if (values.length === 0) {
      return (
        lastScaleRef.current ??
        niceScale(
          0,
          metric === "humidityPct" ? 100 : metric === "pressureHpa" ? 1000 : 30,
          metric,
        )
      );
    }
    const sc = niceScale(Math.min(...values), Math.max(...values), metric);
    lastScaleRef.current = sc;
    return sc;
  }, [points, metric, effectiveStartMs, effectiveEndMs]);

  const ticksX = useMemo(
    () => xTicks(period, effectiveStartMs, effectiveEndMs),
    [period, effectiveStartMs, effectiveEndMs],
  );

  const { segments, dots } = useMemo(() => {
    const w = 320;
    const h = 110;
    const sc = scale;
    const x = (t: number) => ((t - startMs) / (endMs - startMs)) * w;
    const y = (v: number) =>
      h - ((v - sc.domainLo) / (sc.domainHi - sc.domainLo)) * h;
    // Desenha todos os pontos agregados, sem decimação por pixel: o
    // mínimo/máximo por coluna desfazia a suavização da resolução e
    // as resoluções finas ficavam iguais. O teto da interface é 7 dias
    // minuto a minuto (~10 mil pontos), que o SVG aguenta.
    const drawPoints = points.map((p) => ({ t: p.t, v: p[metric] }));
    const gapMs = bucketMs * 2.5;
    const segs: string[] = [];
    const loneDots: { cx: number; cy: number }[] = [];
    let current: { t: number; v: number }[] = [];
    const flush = () => {
      if (current.length === 1) {
        const only = current[0];
        if (only) loneDots.push({ cx: x(only.t), cy: y(only.v) });
      } else if (current.length > 1) {
        segs.push(
          current
            .map(
              (p, i) =>
                `${i === 0 ? "M" : "L"}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`,
            )
            .join(" "),
        );
      }
      current = [];
    };
    for (const point of drawPoints) {
      // Sem valor nesta grandeza (iluminação antes da v1.5.0): a
      // linha quebra aqui — buraco honesto, sem interpolar.
      if (point.v === null) {
        flush();
        continue;
      }
      const prev = current[current.length - 1];
      if (prev && point.t - prev.t > gapMs) flush();
      current.push({ t: point.t, v: point.v });
    }
    flush();
    // Um marcador por ponto agregado quando eles cabem: é o que faz
    // 5 min, 15 min e 1 hora se distinguirem de relance.
    const valuedPoints = drawPoints.filter(
      (p): p is { t: number; v: number } => p.v !== null,
    );
    const markers =
      valuedPoints.length <= 400
        ? valuedPoints.map((p) => ({ cx: x(p.t), cy: y(p.v) }))
        : loneDots;
    return { segments: segs, dots: markers };
    // Só o domínio da escala importa para o desenho: durante o
    // arrasto a escala é recalculada a cada movimento, mas o caminho
    // (até ~10 mil pontos) só é refeito quando o domínio muda de fato.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [points, metric, startMs, endMs, bucketMs, scale.domainLo, scale.domainHi]);

  const xOf = (t: number) =>
    Math.min(320, Math.max(0, ((t - startMs) / (endMs - startMs)) * 320));
  const yOf = (v: number) =>
    110 -
    ((v - scale.domainLo) / (scale.domainHi - scale.domainLo)) * 110;

  // Instante apontado: sem toque, a leitura mais recente. O valor é o
  // ponto gravado mais perto do cursor — se o cursor está num buraco
  // longe de qualquer ponto, não há valor naquele instante.
  const lastPoint = points[points.length - 1] ?? null;
  const pointerT =
    picked && picked.key === pickKey
      ? picked.t
      : (lastPoint?.t ?? effectiveEndMs);
  const nearest = useMemo(() => {
    if (points.length === 0) return null;
    let lo = 0;
    let hi = points.length - 1;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      const midPoint = points[mid];
      if (midPoint && midPoint.t < pointerT) lo = mid + 1;
      else hi = mid;
    }
    const after = points[lo] ?? null;
    const before = lo > 0 ? (points[lo - 1] ?? null) : null;
    if (!before) return after;
    if (!after) return before;
    return pointerT - before.t <= after.t - pointerT ? before : after;
  }, [points, pointerT]);
  const toleranceMs = Math.max(bucketMs * 2, windowMs / 50);
  const shownPoint =
    nearest && Math.abs(nearest.t - pointerT) <= toleranceMs ? nearest : null;
  const shownDate = saoPauloDateFormat.format(
    new Date(shownPoint?.t ?? pointerT),
  );
  const shownDay: DailyExtreme | null =
    data.daily.find((d) => d.date === shownDate) ?? null;
  const showDayEdges = period === "7d";

  const pick = (event: ReactPointerEvent<SVGSVGElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width === 0) return;
    const fraction = Math.min(
      1,
      Math.max(0, (event.clientX - rect.left) / rect.width),
    );
    setPicked({ key: pickKey, t: effectiveStartMs + fraction * windowMs });
  };

  // Arrastar × inspecionar: apertar e mover além do limiar vira
  // arrasto da janela — a cada movimento o pai busca os dados do
  // trecho de destino (com ritmo limitado) e as escalas acompanham;
  // soltar sem arrastar é toque/clique e inspeciona; mouse solto
  // inspeciona ao passar. touchAction "none": o gráfico é dono do
  // gesto — com "pan-y" o navegador do celular roubava o arrasto
  // (rolagem da página), disparava pointercancel e o arrasto era
  // descartado (queixa do Paulo, 2026-12-30). A página continua
  // rolando a partir de fora do gráfico.
  //
  // O destino é ancorado no fim da janela efetiva do apertar, não na
  // janela dos dados: os dados mudam embaixo do dedo conforme as
  // buscas chegam, e a âncora é o que impede a janela de fugir.
  // Avançar além do agora ou voltar antes da primeira leitura não
  // existe: o arrasto trava nas duas pontas em vez de revelar vazio.
  const clampTargetEnd = (targetEndMs: number) =>
    Math.min(
      Date.now(),
      Math.max(minEndMs ?? Number.NEGATIVE_INFINITY, targetEndMs),
    );
  const targetEndFor = (drag: NonNullable<typeof dragRef.current>) =>
    clampTargetEnd(
      drag.startEndMs - (drag.dx / drag.width) * drag.windowMs,
    );

  const onPointerDown = (event: ReactPointerEvent<SVGSVGElement>) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    if (dragRef.current) return; // segundo dedo não rouba o arrasto
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width === 0) return;
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      width: rect.width,
      dx: 0,
      moved: false,
      startEndMs: effectiveEndMs,
      windowMs,
    };
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Sem captura o arrasto ainda funciona dentro do gráfico.
    }
  };

  const onPointerMove = (event: ReactPointerEvent<SVGSVGElement>) => {
    const drag = dragRef.current;
    if (drag && drag.pointerId === event.pointerId) {
      drag.dx = event.clientX - drag.startX;
      if (Math.abs(drag.dx) > 6) drag.moved = true;
      if (drag.moved) {
        const targetEndMs = targetEndFor(drag);
        setSettledTarget(null);
        setDragTargetEndMs(targetEndMs);
        onPanPreview(targetEndMs);
      }
      return;
    }
    // Mouse passando sem apertar: inspeciona.
    if (event.pointerType === "mouse" && event.buttons === 0) pick(event);
  };

  // Soltar para exatamente na posição largada: o pai fixa a janela
  // nesse fim exato e o settled segura o desenho ali até os dados
  // finais chegarem. Cancelamento do gesto pelo sistema também
  // confirma o que já foi arrastado — descartar era o que fazia o
  // arrasto "não avançar" no celular. Só o toque/clique sem arrasto
  // inspeciona, e só no soltar de verdade.
  const endDrag = (
    event: ReactPointerEvent<SVGSVGElement>,
    released: boolean,
  ) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    if (released) drag.dx = event.clientX - drag.startX;
    if (Math.abs(drag.dx) > 6) drag.moved = true;
    setDragTargetEndMs(null);
    if (drag.moved) {
      const targetEndMs = targetEndFor(drag);
      setSettledTarget({ targetEndMs, dataEndAtRelease: endMs });
      onPanEnd(targetEndMs);
    } else {
      onPanEnd(null);
      if (released) pick(event);
    }
  };

  const extremeTime = (iso: string) =>
    data.source === "hourly"
      ? `hora de ${instantLabel(new Date(iso).getTime(), 60)}`
      : instantLabel(new Date(iso).getTime(), 1);

  return (
    <div>
      <div className="grid grid-cols-[3.6rem_1fr] gap-x-1">
        {/* Eixo Y: escala numérica, unidade na marca de cima. */}
        <div className="num relative h-36 text-[10px] text-[var(--dim)]">
          {scale.ticks.map((tick, i) => (
            <span
              key={tick}
              className="absolute right-0 -translate-y-1/2 whitespace-nowrap"
              style={{
                top: `${((scale.domainHi - tick) / (scale.domainHi - scale.domainLo)) * 100}%`,
              }}
            >
              {fmt(tick, scale.decimals)}
              {i === scale.ticks.length - 1 ? ` ${meta.unit}` : ""}
            </span>
          ))}
        </div>
        <svg
          viewBox="0 0 320 110"
          className="h-36 w-full cursor-grab select-none active:cursor-grabbing"
          style={{ touchAction: "none" }}
          preserveAspectRatio="none"
          role="img"
          aria-label={`Gráfico de ${meta.label.toLowerCase()} (${meta.unit}) de ${instantLabel(effectiveStartMs, data.bucketMinutes)} a ${instantLabel(effectiveEndMs, data.bucketMinutes)}: mínimo ${extremes.min ? `${fmt(extremes.min.value, meta.digits)} ${meta.unit}` : "—"}, máximo ${extremes.max ? `${fmt(extremes.max.value, meta.digits)} ${meta.unit}` : "—"}, ${data.samples} leituras gravadas. Passe o mouse ou toque para ver o instante e o dia no quadro abaixo do gráfico; arraste para os lados para ver o histórico anterior ou avançar para o mais recente, com os dados e as escalas acompanhando o arrasto`}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={(event) => endDrag(event, true)}
          onPointerCancel={(event) => endDrag(event, false)}
        >
          {scale.ticks.map((tick) => (
            <line
              key={`y-${tick}`}
              x1={0}
              y1={yOf(tick)}
              x2={320}
              y2={yOf(tick)}
              stroke="var(--border)"
              strokeWidth={1}
              opacity={0.7}
              vectorEffect="non-scaling-stroke"
            />
          ))}
          {ticksX.map((tick) => (
            <line
              key={`x-${tick.t}`}
              x1={((tick.t - effectiveStartMs) / windowMs) * 320}
              y1={0}
              x2={((tick.t - effectiveStartMs) / windowMs) * 320}
              y2={110}
              stroke="var(--border)"
              strokeWidth={1}
              opacity={0.45}
              vectorEffect="non-scaling-stroke"
            />
          ))}
          {/* Dados da última busca, deslocados pelo resíduo até a
              janela efetiva: acompanham o dedo e assentam sem salto
              conforme as buscas do arrasto chegam. */}
          <g transform={`translate(${translatePx.toFixed(1)} 0)`}>
          {showDayEdges &&
            shownDay &&
            [shownDay.dayStart, shownDay.dayEnd]
              .map(
                (iso) =>
                  ((new Date(iso).getTime() - startMs) / windowMs) * 320,
              )
              .filter((x) => x + translatePx > 0.5 && x + translatePx < 319.5)
              .map((x) => (
                <line
                  key={`day-${x}`}
                  x1={x}
                  y1={0}
                  x2={x}
                  y2={110}
                  stroke={meta.color}
                  strokeWidth={1.5}
                  strokeDasharray="4 3"
                  opacity={0.6}
                  vectorEffect="non-scaling-stroke"
                />
              ))}
          {segments.map((line, i) => (
            <path
              key={i}
              d={line}
              fill="none"
              stroke={meta.color}
              strokeWidth={2}
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
          ))}
          {dots.map((dot, i) => (
            <circle key={i} cx={dot.cx} cy={dot.cy} r={2} fill={meta.color} />
          ))}
          {/* Mínima e máxima brutas da janela, marcadas quando cabem
              na escala da resolução; fora dela, ficam só no texto. */}
          {[extremes.min, extremes.max].map((extreme, i) =>
            extreme &&
            extreme.value >= scale.domainLo &&
            extreme.value <= scale.domainHi ? (
              <circle
                key={i}
                cx={xOf(new Date(extreme.at).getTime())}
                cy={yOf(extreme.value)}
                r={3.2}
                fill="var(--surface)"
                stroke={meta.color}
                strokeWidth={2}
                vectorEffect="non-scaling-stroke"
              />
            ) : null,
          )}
          {!dragging && (
            <line
              x1={xOf(pointerT)}
              y1={0}
              x2={xOf(pointerT)}
              y2={110}
              stroke="var(--text)"
              strokeWidth={1.5}
              opacity={0.45}
              vectorEffect="non-scaling-stroke"
            />
          )}
          {!dragging && shownPoint && shownPoint[metric] !== null && (
            <circle
              cx={xOf(shownPoint.t)}
              cy={yOf(shownPoint[metric])}
              r={3.5}
              fill={meta.color}
              stroke="var(--surface)"
              strokeWidth={1.5}
              vectorEffect="non-scaling-stroke"
            />
          )}
          </g>
        </svg>
        <div aria-hidden />
        {/* Eixo X: tempo da janela efetiva, horário de São Paulo —
            durante o arrasto os rótulos já são os do trecho de
            destino, entrando e saindo pelas bordas. */}
        <div className="mt-1 overflow-hidden">
        <div className="num relative h-4 text-[10px] text-[var(--dim)]">
          {ticksX.map((tick) => {
            const fraction = (tick.t - effectiveStartMs) / windowMs;
            return (
              <span
                key={tick.t}
                className="absolute top-0 whitespace-nowrap"
                style={{
                  left: `${fraction * 100}%`,
                  transform:
                    fraction < 0.04
                      ? "none"
                      : fraction > 0.96
                        ? "translateX(-100%)"
                        : "translateX(-50%)",
                }}
              >
                {tick.label}
              </span>
            );
          })}
        </div>
        </div>
      </div>

      {(extremes.min || extremes.max) && (
        <p className="num mt-1.5 flex flex-wrap gap-x-4 gap-y-0.5 text-xs text-[var(--dim)]">
          {extremes.min && (
            <span>
              mín{" "}
              <strong style={{ color: meta.color }}>
                {fmt(extremes.min.value, meta.digits)} {meta.unit}
              </strong>{" "}
              · {extremeTime(extremes.min.at)}
            </span>
          )}
          {extremes.max && (
            <span>
              máx{" "}
              <strong style={{ color: meta.color }}>
                {fmt(extremes.max.value, meta.digits)} {meta.unit}
              </strong>{" "}
              · {extremeTime(extremes.max.at)}
            </span>
          )}
        </p>
      )}

      <p className="num mt-2 text-xs text-[var(--dim)]">
        {dragging
          ? `vendo ${windowLabel(effectiveStartMs, effectiveEndMs)} · solte para parar aqui`
          : "arraste para os lados para ver o histórico anterior ou avançar · toque para inspecionar"}
      </p>

      {/* Quadro do cursor: instante apontado + dia apontado. Sem
          rótulo de média da resolução (Paulo, 2026-12-30). */}
      <div className="mt-3 rounded-xl bg-[var(--surface-2)] px-3 py-2.5">
        <p className="text-sm font-semibold">
          {instantLabel(shownPoint?.t ?? pointerT, data.bucketMinutes)}
          <span className="font-normal text-[var(--dim)]">
            {shownPoint
              ? picked && picked.key === pickKey
                ? ""
                : " · última leitura"
              : " · sem leitura neste instante"}
          </span>
        </p>
        <div className="mt-2 grid grid-cols-2 gap-2 min-[480px]:grid-cols-4">
          {(Object.keys(METRICS) as Metric[]).map((key) => {
            const m = METRICS[key];
            const value = shownPoint ? shownPoint[key] : null;
            return (
              <div key={key}>
                <p
                  className="text-xs font-semibold uppercase tracking-wide"
                  style={{ color: m.color }}
                >
                  {m.label}
                </p>
                <p className="num mt-0.5 whitespace-nowrap text-base font-semibold">
                  {value !== null ? `${fmt(value, m.digits)} ${m.unit}` : "—"}
                </p>
              </div>
            );
          })}
        </div>
        <div className="mt-3 border-t border-[var(--border)] pt-2.5">
          <DailyStats day={shownDay} dateKey={shownDate} />
        </div>
      </div>
    </div>
  );
}

// Tendência da pressão nas últimas 3 horas, do histórico de minuto
// que o status já traz (180 leituras). Só aparece com cobertura de
// verdade (>= 2h45); limiar de 0,5 hPa separa subindo/caindo de
// estável, para não chamar ruído de tendência.
function PressureTrend({ history }: { history: HistoryPoint[] }) {
  if (history.length < 2) return null;
  const last = history[history.length - 1];
  const first = history[0];
  if (!last || !first) return null;
  const lastT = new Date(last.received_at).getTime();
  const target = lastT - 3 * 3600000;
  let ref: HistoryPoint | null = null;
  for (const point of history) {
    const t = new Date(point.received_at).getTime();
    if (t <= target) ref = point;
    else break;
  }
  if (!ref) {
    if (lastT - new Date(first.received_at).getTime() < 165 * 60000) {
      return null;
    }
    ref = first;
  }
  const delta = last.pressureHpa - ref.pressureHpa;
  const label = delta > 0.5 ? "subindo" : delta < -0.5 ? "caindo" : "estável";
  const Icon = delta > 0.5 ? TrendingUp : delta < -0.5 ? TrendingDown : Minus;
  return (
    <p className="num mt-1 inline-flex items-center gap-1 text-xs text-[var(--dim)]">
      <Icon size={13} aria-hidden />
      {label} {delta > 0 ? "+" : delta < 0 ? "−" : ""}
      {fmt(Math.abs(delta), 1)} hPa em 3 h
    </p>
  );
}

function DeltaLabel({
  delta,
  unit,
  digits,
}: {
  delta: number | null;
  unit: string;
  digits: number;
}) {
  if (delta === null || Math.abs(delta) < 0.05) return null;
  const up = delta > 0;
  const Icon = up ? TrendingUp : TrendingDown;
  return (
    <span className="num inline-flex items-center gap-1 text-xs text-[var(--dim)]">
      <Icon size={13} aria-hidden />
      {up ? "+" : "−"}
      {fmt(Math.abs(delta), digits)} {unit} na última hora
    </span>
  );
}


// ---- Movimento (MPU-6050, firmware v1.8.0) ----

type Reading = NonNullable<Status["sensor"]>["reading"];
type MotionState = NonNullable<Reading["motionState"]>;
type MotionEvent = NonNullable<Reading["motionEvent"]>;

function motionStateLabel(state: MotionState): string {
  const labels: Record<MotionState, string> = {
    still: "Parado",
    moved: "Mexeu",
    tilted: "Inclinado",
    fall: "Queda",
    absent: "Sensor ausente",
  };
  return labels[state];
}

function motionStateColor(state: MotionState): string {
  if (state === "still") return "var(--ok)";
  if (state === "fall" || state === "absent") return "var(--danger)";
  return "var(--accent)";
}

function motionEventLabel(event: MotionEvent): string {
  const labels: Record<MotionEvent, string> = {
    none: "nenhum evento ainda",
    moved: "mexida",
    tilted: "inclinação",
    fall: "queda",
    double_tap: "dois toques",
  };
  return labels[event];
}

// Valor com sinal explícito para os eixos: +0,02 / −0,98.
function signed(value: number, digits: number): string {
  return `${value > 0 ? "+" : value < 0 ? "−" : ""}${fmt(Math.abs(value), digits)}`;
}

function AxisCell({
  label,
  value,
  unit,
  digits,
}: {
  label: string;
  value: number | null;
  unit: string;
  digits: number;
}) {
  return (
    <div className="rounded-xl bg-[var(--surface-2)] px-3 py-2.5 text-center">
      <p className="text-[11px] font-bold uppercase tracking-wide text-[var(--dim)]">
        {label}
      </p>
      <p className="num mt-0.5 text-lg font-semibold">
        {value !== null ? signed(value, digits) : "—"}
        <span className="ml-1 text-xs font-medium text-[var(--dim)]">
          {unit}
        </span>
      </p>
    </div>
  );
}

function MotionSection({
  configured,
  isOwner,
  reading,
  availability,
  stale,
  readingAgeS,
  measuredAt,
  now,
  calibrating,
  notice,
  onCalibrate,
}: {
  configured: boolean;
  isOwner: boolean;
  reading: Reading | null;
  availability: "online" | "offline" | null;
  stale: boolean;
  readingAgeS: number | null;
  measuredAt: string | null;
  now: number;
  calibrating: boolean;
  notice: string | null;
  onCalibrate: () => void;
}) {
  const legacy = reading !== null && reading.mpuOk === null;
  const absent = reading?.mpuOk === false;
  const present = reading?.mpuOk === true;
  const badge = !isOwner
    ? { label: "Só o dono", color: "var(--dim)" }
    : !reading
      ? { label: "Sem leitura", color: "var(--dim)" }
      : legacy
        ? { label: "Aguardando v1.8.0", color: "var(--dim)" }
        : absent
          ? { label: "Sensor ausente", color: "var(--danger)" }
          : reading.motionState !== null
            ? {
                label: motionStateLabel(reading.motionState),
                color: motionStateColor(reading.motionState),
              }
            : { label: "Sensor presente", color: "var(--ok)" };
  const eventWhen =
    reading && reading.motionEvent !== null && reading.motionEvent !== "none"
      ? clockLabel(reading.motionEventEpoch)
      : null;

  return (
    <section
      className="mt-5 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-5"
      aria-label="Movimento da estação (sensor MPU-6050)"
    >
      <div className="flex items-center justify-between gap-3">
        <h2 className="flex items-center gap-2.5 text-base font-bold">
          <span className="flex h-9 w-9 items-center justify-center rounded-full bg-[var(--surface-2)] text-[var(--accent)]">
            <Move3d size={18} aria-hidden />
          </span>
          Movimento
        </h2>
        <span
          className="rounded-full border border-[var(--border)] px-3 py-1.5 text-sm font-semibold"
          style={{ color: badge.color }}
          role="status"
        >
          {calibrating ? "Recalibrando…" : badge.label}
        </span>
      </div>
      <p className="mt-2 text-xs text-[var(--dim)]">
        Sensor MPU-6050 (I2C 0x68, INT no GPIO5) — teste inicial, todos
        os sinais ao vivo no mesmo ritmo do painel.
        {reading && (
          <>
            {" "}
            Última leitura {relativeLabel(measuredAt, now)}
            {stale && readingAgeS !== null
              ? ` (leitura velha, de há ${readingAgeLabel(readingAgeS)})`
              : ""}
            .
          </>
        )}
      </p>

      {!configured && (
        <p className="mt-4 text-sm leading-relaxed text-[var(--dim)]">
          A leitura do sensor ainda não está configurada — cole a
          credencial esp32-clima na aba Clima para o painel ouvir a
          placa.
        </p>
      )}
      {configured && !isOwner && (
        <p className="mt-4 text-sm leading-relaxed text-[var(--dim)]">
          Os sinais de movimento são diagnóstico da placa e ficam só
          para o dono do painel.
        </p>
      )}
      {configured && isOwner && !reading && (
        <p className="mt-4 text-sm leading-relaxed text-[var(--dim)]">
          Ainda sem leitura da placa para saber do sensor de movimento.
        </p>
      )}

      {configured && isOwner && reading && (
        <>
          {availability === "offline" && (
            <p
              role="status"
              className="mt-4 rounded-xl border border-[var(--border)] px-4 py-3 text-sm leading-relaxed"
            >
              Placa <strong>offline</strong> — os sinais abaixo são os
              da última leitura ({relativeLabel(measuredAt, now)}), não
              o movimento de agora.
            </p>
          )}
          {availability === "online" && stale && (
            <p
              role="status"
              className="mt-4 rounded-xl border px-4 py-3 text-sm leading-relaxed"
              style={{ borderColor: "var(--accent)" }}
            >
              Leitura velha
              {readingAgeS !== null
                ? `, de há ${readingAgeLabel(readingAgeS)}`
                : ""}{" "}
              — a placa consta online, mas não publica leitura nova; os
              sinais abaixo são os últimos recebidos.
            </p>
          )}
          {legacy && (
            <p className="mt-4 text-sm leading-relaxed text-[var(--dim)]">
              A placa
              {reading.firmware ? ` está na v${reading.firmware} e` : ""}{" "}
              ainda não informa o MPU-6050 — aguardando firmware v1.8.0.
              Os sinais e o botão liberam quando ela voltar nessa
              versão; nada aqui é zero inventado.
            </p>
          )}
          {absent && (
            <p
              role="status"
              className="mt-4 rounded-xl border px-4 py-3 text-sm leading-relaxed"
              style={{ borderColor: "var(--danger)" }}
            >
              O MPU-6050 não está respondendo (mpu_ok=false) — sem
              sinais para mostrar. Confira 3V3, GND, SDA no GPIO8, SCL
              no GPIO9 (endereço 0x68) e o INT no GPIO5.
            </p>
          )}

          {!legacy && (
            <>
              <dl className="mt-4 grid grid-cols-2 gap-x-4 gap-y-3 text-sm">
                <div>
                  <dt className="text-xs font-semibold uppercase tracking-wide text-[var(--dim)]">
                    Sensor
                  </dt>
                  <dd className="mt-0.5 font-semibold">
                    {present
                      ? "MPU-6050 presente"
                      : "MPU-6050 ausente"}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs font-semibold uppercase tracking-wide text-[var(--dim)]">
                    Baseline
                  </dt>
                  <dd className="mt-0.5 font-semibold">
                    {reading.motionBaselineOk === true
                      ? "calibrada"
                      : reading.motionBaselineOk === false
                        ? "sem calibração"
                        : "—"}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs font-semibold uppercase tracking-wide text-[var(--dim)]">
                    Inclinação
                  </dt>
                  <dd className="num mt-0.5 text-xl font-semibold">
                    {reading.tiltDeg !== null
                      ? `${fmt(reading.tiltDeg, 1)}°`
                      : "—"}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs font-semibold uppercase tracking-wide text-[var(--dim)]">
                    Temperatura do chip do MPU
                  </dt>
                  <dd className="num mt-0.5 text-xl font-semibold">
                    {reading.mpuTempC !== null
                      ? `${fmt(reading.mpuTempC, 1)} °C`
                      : "—"}
                    <span className="block text-xs font-medium text-[var(--dim)]">
                      interna do chip, não é a do ambiente
                    </span>
                  </dd>
                </div>
                <div>
                  <dt className="text-xs font-semibold uppercase tracking-wide text-[var(--dim)]">
                    Calibrações da baseline
                  </dt>
                  <dd className="num mt-0.5 text-xl font-semibold">
                    {reading.motionBaselineCount !== null
                      ? reading.motionBaselineCount.toLocaleString(
                          "pt-BR",
                        )
                      : "—"}
                    <span className="block text-xs font-medium text-[var(--dim)]">
                      {reading.motionCalibrateFailCount !== null
                        ? `recusas: ${reading.motionCalibrateFailCount.toLocaleString("pt-BR")}`
                        : "contadores ainda não publicados"}
                    </span>
                  </dd>
                </div>
                <div>
                  <dt className="text-xs font-semibold uppercase tracking-wide text-[var(--dim)]">
                    Último evento
                  </dt>
                  <dd className="mt-0.5 font-semibold">
                    {reading.motionEvent !== null
                      ? motionEventLabel(reading.motionEvent)
                      : "—"}
                    {eventWhen && (
                      <span className="num block text-xs font-medium text-[var(--dim)]">
                        {eventWhen}
                      </span>
                    )}
                  </dd>
                </div>
              </dl>

              {present && reading.motionBaselineOk === false && (
                <p className="mt-3 text-sm leading-relaxed text-[var(--dim)]">
                  A baseline ainda não está calibrada: deixe a estação
                  parada, na posição normal de uso, e toque
                  “Recalibrar baseline” sem encostar nela até confirmar.
                </p>
              )}

              <h3 className="mt-5 text-xs font-semibold uppercase tracking-wide text-[var(--dim)]">
                Aceleração (g)
              </h3>
              <div className="mt-2 grid grid-cols-3 gap-2">
                <AxisCell label="X" value={reading.accelXG} unit="g" digits={2} />
                <AxisCell label="Y" value={reading.accelYG} unit="g" digits={2} />
                <AxisCell label="Z" value={reading.accelZG} unit="g" digits={2} />
              </div>
              <h3 className="mt-4 text-xs font-semibold uppercase tracking-wide text-[var(--dim)]">
                Giroscópio (°/s)
              </h3>
              <div className="mt-2 grid grid-cols-3 gap-2">
                <AxisCell label="X" value={reading.gyroXDps} unit="°/s" digits={1} />
                <AxisCell label="Y" value={reading.gyroYDps} unit="°/s" digits={1} />
                <AxisCell label="Z" value={reading.gyroZDps} unit="°/s" digits={1} />
              </div>

              <h3 className="mt-5 text-xs font-semibold uppercase tracking-wide text-[var(--dim)]">
                Eventos desde que a placa ligou
              </h3>
              <div className="mt-2 grid grid-cols-4 gap-2 text-center">
                {(
                  [
                    ["Total", reading.motionEventsTotal],
                    ["Mexidas", reading.movedCount],
                    ["Quedas", reading.fallCount],
                    ["Dois toques", reading.doubleTapCount],
                  ] as const
                ).map(([label, value]) => (
                  <div
                    key={label}
                    className="rounded-xl bg-[var(--surface-2)] px-2 py-2.5"
                  >
                    <p className="num text-lg font-semibold">
                      {value !== null
                        ? value.toLocaleString("pt-BR")
                        : "—"}
                    </p>
                    <p className="text-[11px] font-bold uppercase tracking-wide text-[var(--dim)]">
                      {label}
                    </p>
                  </div>
                ))}
              </div>
            </>
          )}

          <button
            type="button"
            disabled={calibrating || legacy}
            onClick={onCalibrate}
            className="mt-5 flex w-full items-center justify-center gap-2 rounded-xl bg-[var(--accent)] px-4 py-3 font-bold text-[var(--on-accent)] disabled:opacity-60"
          >
            <Crosshair size={17} aria-hidden />
            {calibrating ? "Recalibrando…" : "Recalibrar baseline"}
          </button>
          <p className="mt-3 text-xs leading-relaxed text-[var(--dim)]">
            {legacy
              ? "O botão libera quando a placa voltar na v1.8.0. "
              : "Deixe a estação totalmente parada, na posição normal de uso, e não encoste nela até a placa confirmar. "}
            Também dá para pedir por voz: “recalibra o movimento”.
          </p>
          {notice && (
            <p role="status" className="mt-3 text-sm leading-relaxed">
              {notice}
            </p>
          )}
        </>
      )}
    </section>
  );
}

export function App() {
  const queryClient = useQueryClient();
  const status = useQuery({
    queryKey: ["climate-status"],
    queryFn: () => api.getClimateStatus({}),
    refetchInterval: 5000,
  });
  const data = status.data;
  const configured = data?.live.configured === true;
  const isOwner = data?.live.isOwner === true;

  // Aba ativa: Clima (layout de sempre) ou Movimento (MPU-6050).
  const [view, setView] = useState<"clima" | "movimento">("clima");
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  // Leitura ao vivo no backend, no ritmo que o servidor manda
  // (next_retry_ms): um leitor por vez, pacing e backoff moram lá.
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const refresh = useMutation({
    mutationFn: (force: boolean) => api.refreshSensorState({ force }),
    onSuccess: () => setRefreshError(null),
    onError: (error) =>
      setRefreshError(
        error instanceof Error
          ? error.message
          : "A leitura do sensor falhou antes de responder.",
      ),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ["climate-status"] });
    },
  });
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  const triggerRefresh = (force: boolean) => {
    if (!refreshRef.current.isPending) refreshRef.current.mutate(force);
  };

  // Calibração da iluminação (LDR, firmware v1.5.0): o botão manda
  // o comando e espera a placa confirmar
  // pelo light_pct/light_calibrated do estado republicado, sem
  // otimismo. Apagar a calibração pede confirmação em dois toques.
  const [lightNotice, setLightNotice] = useState<string | null>(null);
  const [lightMode, setLightMode] = useState<"dark" | "light" | "reset" | null>(
    null,
  );
  const [confirmLightReset, setConfirmLightReset] = useState(false);
  const calibrateLight = useMutation({
    mutationFn: (mode: "dark" | "light" | "reset") =>
      api.calibrateLight({ mode }),
    onMutate: (mode) => {
      setLightMode(mode);
      setLightNotice(null);
      setConfirmLightReset(false);
    },
    onSuccess: (result) => setLightNotice(result.message),
    onError: (error) =>
      setLightNotice(
        error instanceof Error
          ? error.message
          : "O comando de calibração falhou antes de responder.",
      ),
    onSettled: () => {
      setLightMode(null);
      void queryClient.invalidateQueries({ queryKey: ["climate-status"] });
      void queryClient.invalidateQueries({ queryKey: ["climate-history"] });
    },
  });

  // Modo noturno (firmware v1.6.0): o botão manda
  // night=auto/on/off e espera a placa confirmar pelo
  // night_mode/night_active do estado republicado, sem otimismo.
  const [nightNotice, setNightNotice] = useState<string | null>(null);
  const [nightTarget, setNightTarget] = useState<
    "auto" | "on" | "off" | null
  >(null);
  const setNightMode = useMutation({
    mutationFn: (mode: "auto" | "on" | "off") =>
      api.setNightMode({ mode }),
    onMutate: (mode) => {
      setNightTarget(mode);
      setNightNotice(null);
    },
    onSuccess: (result) => setNightNotice(result.message),
    onError: (error) =>
      setNightNotice(
        error instanceof Error
          ? error.message
          : "O comando do modo noturno falhou antes de responder.",
      ),
    onSettled: () => {
      setNightTarget(null);
      void queryClient.invalidateQueries({ queryKey: ["climate-status"] });
    },
  });

  // Recalibração da baseline do MPU-6050 (firmware v1.8.0): o botão
  // manda motion=calibrate e espera a placa confirmar pelo
  // motion_baseline_count aumentando (recusa: fail_count aumenta),
  // sem otimismo — republicação sozinha nunca confirma. Placa
  // offline, sensor ausente ou calibração recusada voltam como
  // erro honesto da ação.
  const [motionNotice, setMotionNotice] = useState<string | null>(null);
  const calibrateMotion = useMutation({
    mutationFn: () => api.calibratemotion({}),
    onMutate: () => setMotionNotice(null),
    onSuccess: (result) => setMotionNotice(result.message),
    onError: (error) =>
      setMotionNotice(
        error instanceof Error
          ? error.message
          : "O comando de recalibração falhou antes de responder.",
      ),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ["climate-status"] });
    },
  });

  useEffect(() => {
    if (!configured || !isOwner) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const schedule = (delayMs: number) => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => void run(), delayMs);
    };
    const run = async () => {
      if (cancelled) return;
      if (refreshRef.current.isPending) {
        schedule(400);
        return;
      }
      let nextRetryMs = 5000;
      try {
        const result = await refreshRef.current.mutateAsync(false);
        nextRetryMs = result.next_retry_ms;
      } catch {
        // onError já mostra a falha; o loop continua e se cura sozinho.
      }
      if (cancelled) return;
      schedule(
        document.visibilityState === "visible"
          ? Math.max(250, nextRetryMs)
          : Math.max(15000, nextRetryMs),
      );
    };
    const wake = () => {
      if (document.visibilityState === "visible") schedule(0);
    };
    schedule(0);
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("focus", wake);
    window.addEventListener("pageshow", wake);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("focus", wake);
      window.removeEventListener("pageshow", wake);
    };
  }, [configured, isOwner]);

  // ---- Configuração da credencial ----
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [showConfig, setShowConfig] = useState(false);
  // Saúde da placa: recolhível, fechada por padrão.
  const [showHealth, setShowHealth] = useState(false);

  const saveConfig = useMutation({
    mutationFn: () => api.saveLiveConfig({ username: username.trim(), password }),
    onSuccess: () => {
      setPassword("");
      setFormError(null);
      setNotice("Credencial salva no servidor do painel. Lendo o sensor…");
      setShowConfig(false);
      void queryClient.invalidateQueries({ queryKey: ["climate-status"] });
      // Primeira leitura já, sem esperar o loop (force pula só o pacing).
      setTimeout(() => triggerRefresh(true), 300);
    },
    onError: (error) =>
      setFormError(
        error instanceof Error ? error.message : "Não consegui salvar a credencial.",
      ),
  });

  const deleteConfig = useMutation({
    mutationFn: () => api.deleteLiveConfig({}),
    onSuccess: () => {
      setConfirmDelete(false);
      setNotice("Credencial apagada. A leitura ao vivo está desligada.");
      void queryClient.invalidateQueries({ queryKey: ["climate-status"] });
    },
    onError: (error) =>
      setFormError(
        error instanceof Error ? error.message : "Não consegui apagar a credencial.",
      ),
  });

  const onSaveConfig = (event: FormEvent) => {
    event.preventDefault();
    if (!username.trim()) {
      setFormError("Cole o usuário da credencial esp32-clima (o que o painel do MQTTY mostra).");
      return;
    }
    if (!password.trim()) {
      setFormError("Cole a senha da credencial esp32-clima.");
      return;
    }
    setFormError(null);
    saveConfig.mutate();
  };

  const [metric, setMetric] = useState<Metric>("temperatureC");
  const [period, setPeriod] = useState<Period>("24h");
  const [bucket, setBucket] = useState(5);
  // Fim da janela exibida: null = agora (ao vivo, recarrega sozinha);
  // um instante = janela arrastada para o passado, parada no tempo
  // até voltar/avançar ou apertar Agora.
  const [windowEndMs, setWindowEndMs] = useState<number | null>(null);
  // Durante o arrasto: fim exato da janela sob o dedo (o rótulo do
  // intervalo acompanha) e a busca de prévia do trecho de destino,
  // com ritmo limitado para não inundar o servidor a cada movimento.
  const [dragEndMs, setDragEndMs] = useState<number | null>(null);
  const previewTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const previewPendingRef = useRef<{
    key: string;
    value: number | null;
  } | null>(null);
  const previewLastAtRef = useRef(0);
  const previewLastKeyRef = useRef<string | null>(null);
  const previewGenerationRef = useRef(0);
  useEffect(
    () => () => {
      if (previewTimerRef.current) clearTimeout(previewTimerRef.current);
    },
    [],
  );
  const periodConfig = PERIODS.find((p) => p.key === period) ?? {
    key: "24h" as Period,
    label: "24h",
    windowMs: 86400000,
  };
  const historyQuery = useQuery({
    queryKey: ["climate-history", period, bucket, windowEndMs],
    queryFn: () =>
      api.getHistory({
        period,
        bucketMinutes: bucket,
        ...(windowEndMs !== null ? { endAtMs: windowEndMs } : {}),
      }),
    enabled: Boolean(data && (configured || data.historyInfo.samples > 0)),
    // Janela no passado não recarrega; ao vivo, 7 dias minuto a
    // minuto é muita leitura e recarrega mais devagar.
    refetchInterval:
      windowEndMs !== null
        ? false
        : bucket === 1 && period === "7d"
          ? 120000
          : 30000,
    placeholderData: (previous) => previous,
  });

  // Navegação da janela: voltar/avançar uma janela inteira, arrastar
  // um trecho qualquer, Agora volta ao presente. Não passa do agora
  // nem de antes da primeira leitura gravada. Durante o arrasto o
  // intervalo exibido é o debaixo do dedo, não o da última busca.
  const isLiveWindow =
    dragEndMs !== null ? dragEndMs >= now - 30000 : windowEndMs === null;
  const displayedEndMs =
    dragEndMs ??
    windowEndMs ??
    (historyQuery.data
      ? new Date(historyQuery.data.windowEnd).getTime()
      : now);
  const displayedStartMs = displayedEndMs - periodConfig.windowMs;
  const oldestMs = (() => {
    const candidates = [
      data?.historyInfo.oldestAt,
      data?.historyInfo.minuteOldestAt,
      data?.historyInfo.hourlyOldestAt,
    ]
      .filter((iso): iso is string => Boolean(iso))
      .map((iso) => new Date(iso).getTime());
    return candidates.length > 0 ? Math.min(...candidates) : null;
  })();
  const canGoBack =
    oldestMs !== null && displayedStartMs > oldestMs + 1000;

  // Cancela a prévia do arrasto (timer + pendente) e invalida
  // qualquer disparo já agendado, para uma prévia velha nunca
  // sobrescrever a posição final largada ou uma navegação nova.
  const cancelPreview = () => {
    previewGenerationRef.current += 1;
    if (previewTimerRef.current) clearTimeout(previewTimerRef.current);
    previewTimerRef.current = null;
    previewPendingRef.current = null;
    previewLastKeyRef.current = null;
    setDragEndMs(null);
  };

  const goToWindowEnd = (endMs: number) => {
    cancelPreview();
    const nowMs = Date.now();
    const minEndMs =
      oldestMs !== null ? oldestMs + periodConfig.windowMs : 0;
    const clamped = Math.max(endMs, minEndMs);
    // Chegou (ou passou) do presente: volta a ser janela ao vivo.
    setWindowEndMs(clamped >= nowMs - 30000 ? null : Math.round(clamped));
  };
  const stepWindow = (direction: -1 | 1) =>
    goToWindowEnd(displayedEndMs + direction * periodConfig.windowMs);

  // Arrasto em andamento: o gráfico já mostra os dados do trecho de
  // destino, então cada movimento pede a janela daquele ponto — mas
  // quantizada (passos de ~1/240 da janela, nunca menos que a
  // resolução) e com ritmo limitado conforme o tamanho da resposta
  // (7 dias minuto a minuto são ~10 mil pontos por busca). O desenho
  // acompanha o dedo pelo resíduo; a busca só precisa chegar perto.
  // Perto do presente a prévia vira a janela ao vivo (null).
  const onPanPreview = (targetEndMs: number) => {
    setDragEndMs((prev) =>
      prev !== null && Math.abs(prev - targetEndMs) < 1000
        ? prev
        : targetEndMs,
    );
    const nowMs = Date.now();
    const minEndMs =
      oldestMs !== null ? oldestMs + periodConfig.windowMs : 0;
    const clamped = Math.min(nowMs, Math.max(minEndMs, targetEndMs));
    const stepMs = Math.max(
      bucket * 60000,
      Math.round(periodConfig.windowMs / 240),
    );
    const quantized = Math.max(
      minEndMs,
      Math.round(clamped / stepMs) * stepMs,
    );
    const value = quantized >= nowMs - 30000 ? null : quantized;
    const key = `${period}-${bucket}-${value}`;
    if (key === previewLastKeyRef.current) {
      previewPendingRef.current = null;
      return;
    }
    previewPendingRef.current = { key, value };
    if (previewTimerRef.current) return; // o disparo pendente pega o último
    const pointsEstimate = periodConfig.windowMs / (bucket * 60000);
    const intervalMs =
      pointsEstimate > 4000 ? 300 : pointsEstimate > 1200 ? 180 : 90;
    const generation = previewGenerationRef.current;
    const fire = () => {
      previewTimerRef.current = null;
      if (generation !== previewGenerationRef.current) return;
      const pending = previewPendingRef.current;
      previewPendingRef.current = null;
      if (!pending || pending.key === previewLastKeyRef.current) return;
      previewLastKeyRef.current = pending.key;
      previewLastAtRef.current = Date.now();
      setWindowEndMs(pending.value);
    };
    const delayMs = Math.max(
      0,
      intervalMs - (nowMs - previewLastAtRef.current),
    );
    if (delayMs === 0) fire();
    else previewTimerRef.current = setTimeout(fire, delayMs);
  };

  // Soltou: para exatamente onde largou (fim exato, sem quantização
  // da prévia). Toque sem arrasto (null) não mexe na janela.
  const onPanEnd = (targetEndMs: number | null) => {
    cancelPreview();
    if (targetEndMs !== null) goToWindowEnd(targetEndMs);
  };
  const onChartKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      stepWindow(-1);
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      stepWindow(1);
    } else if (event.key === "Home") {
      event.preventDefault();
      cancelPreview();
      setWindowEndMs(null);
    }
  };

  const sensor = data?.sensor ?? null;
  const reading = sensor?.reading ?? null;
  const availability = sensor?.availability ?? null;
  const hasValues =
    reading !== null &&
    reading.sensorOk &&
    reading.temperatureC !== null &&
    reading.humidityPct !== null &&
    reading.pressureHpa !== null;
  const history = data?.history ?? [];
  const readingStatus = data?.live.readingStatus ?? null;
  const readingMessage = data?.live.readingMessage ?? null;

  // Leitura velha com placa online (auditoria P1-1): o selo não pode
  // dizer só "online" com valores congelados — âmbar e dito por extenso,
  // com banner visível fora da Saúde recolhida. Valores nunca escondidos.
  const sensorStale = sensor?.stale ?? false;
  const statusPill = !configured
    ? { label: "Leitura não configurada", color: "var(--dim)", Icon: KeyRound }
    : availability === "online" && sensorStale
      ? { label: "Online · leitura velha", color: "var(--accent)", Icon: Wifi }
      : availability === "online"
        ? { label: "Placa online", color: "var(--ok)", Icon: Wifi }
        : availability === "offline"
          ? { label: "Placa offline", color: "var(--danger)", Icon: WifiOff }
          : { label: "Aguardando a placa", color: "var(--dim)", Icon: Wifi };

  // Exporta os pontos da janela/resolução exibidos em CSV
  // (separador ; e decimal com vírgula, para abrir direto no Excel).
  const exportCsv = () => {
    const hist = historyQuery.data;
    if (!hist || hist.points.length === 0) return;
    const num = (v: number, digits: number) =>
      v.toFixed(digits).replace(".", ",");
    const lines = [
      "data_hora (America/Sao_Paulo);temperatura_c;umidade_pct;pressao_hpa;iluminacao_pct",
      ...hist.points.map((point) => {
        const when = new Date(point.t).toLocaleString("pt-BR", {
          day: "2-digit",
          month: "2-digit",
          year: "numeric",
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit",
          timeZone: SP_TZ,
        });
        return `${when};${num(point.temperatureC, 1)};${num(point.humidityPct, 1)};${num(point.pressureHpa, 1)};${point.lightPct !== null ? num(point.lightPct, 1) : ""}`;
      }),
    ];
    const blob = new Blob(["\uFEFF" + lines.join("\r\n")], {
      type: "text/csv;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `clima-${hist.period}-${bucketLabel(hist.bucketMinutes).replace(/\s+/g, "")}-desde-${saoPauloDateFormat.format(new Date(hist.windowStart))}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  };

  const configForm = (
    <form onSubmit={onSaveConfig} className="mt-4 space-y-3">
      <div>
        <label htmlFor="mqtt-username" className="text-sm font-semibold">
          Usuário da credencial esp32-clima
        </label>
        <input
          {...FIELDS.saveLiveConfig.username}
          id="mqtt-username"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          placeholder="usuário que o painel do MQTTY mostra"
          value={username}
          onChange={(e) => setUsername(e.target.value)}
          className="num mt-1 w-full rounded-xl border border-[var(--border)] bg-[var(--surface-2)] px-3 py-2.5 text-base text-[var(--text)] outline-none focus:border-[var(--accent)]"
        />
      </div>
      <div>
        <label htmlFor="mqtt-password" className="text-sm font-semibold">
          Senha
        </label>
        <input
          {...FIELDS.saveLiveConfig.password}
          id="mqtt-password"
          type="password"
          autoComplete="off"
          placeholder="senha da credencial (a mesma do secrets.h)"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          className="num mt-1 w-full rounded-xl border border-[var(--border)] bg-[var(--surface-2)] px-3 py-2.5 text-base text-[var(--text)] outline-none focus:border-[var(--accent)]"
        />
      </div>
      {formError && (
        <p role="alert" className="text-sm text-[var(--danger)]">
          {formError}
        </p>
      )}
      <button
        type="submit"
        disabled={saveConfig.isPending}
        className="w-full rounded-xl bg-[var(--accent)] px-4 py-3 font-bold text-[var(--on-accent)] disabled:opacity-60"
      >
        {saveConfig.isPending ? "Salvando…" : "Salvar e ler o sensor"}
      </button>
      <p className="text-xs text-[var(--dim)]">
        Senha guardada só no servidor do painel.
      </p>
    </form>
  );

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text)]">
      <SafeAreaTopScrim backgroundColor="var(--bg)" />
      <main className="mx-auto w-full max-w-2xl px-4 pb-10 pt-4">
        {/* Status + última atualização */}
        <div className="flex items-center justify-between gap-3">
          <span
            className="inline-flex items-center gap-2 rounded-full border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-sm font-semibold"
            style={{ color: statusPill.color }}
          >
            <statusPill.Icon size={15} aria-hidden />
            {statusPill.label}
          </span>
          <div className="flex items-center gap-2">
            {(
              <button
                type="button"
                aria-label="Ler o sensor agora"
                onClick={() => triggerRefresh(true)}
                disabled={refresh.isPending || !configured || !isOwner}
                className="flex h-9 w-9 items-center justify-center rounded-full border border-[var(--border)] bg-[var(--surface)] disabled:opacity-60"
              >
                <RefreshCw
                  size={16}
                  aria-hidden
                  className={refresh.isPending ? "animate-spin" : undefined}
                />
              </button>
            )}
          </div>
        </div>

        {status.isPending && (
          <p className="py-16 text-center text-[var(--dim)]">Carregando o painel…</p>
        )}
        {status.error && (
          <p role="alert" className="py-16 text-center text-[var(--danger)]">
            Não consegui carregar o painel. Feche e abra de novo.
          </p>
        )}

        {data && (
          <nav
            className="mt-4 grid grid-cols-2 gap-1 rounded-full border border-[var(--border)] bg-[var(--surface)] p-1"
            aria-label="Abas do painel"
          >
            {(
              [
                ["clima", "Clima"],
                ["movimento", "Movimento"],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                aria-pressed={view === key}
                onClick={() => setView(key)}
                className={`flex items-center justify-center gap-2 rounded-full px-4 py-2.5 text-sm font-bold ${
                  view === key
                    ? "bg-[var(--accent)] text-[var(--on-accent)]"
                    : "text-[var(--dim)]"
                }`}
              >
                {key === "movimento" && <Move3d size={16} aria-hidden />}
                {label}
              </button>
            ))}
          </nav>
        )}
        {data && notice && (
          <p role="status" className="mt-4 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-4 py-3 text-sm">
            {notice}
          </p>
        )}
        {data && refreshError && (
          <p role="alert" className="mt-4 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-4 py-3 text-sm text-[var(--danger)]">
            {refreshError}
          </p>
        )}
        {data && view === "movimento" && (
          <MotionSection
            configured={configured}
            isOwner={isOwner}
            reading={reading}
            availability={availability}
            stale={sensorStale}
            readingAgeS={sensor?.reading_age_s ?? null}
            measuredAt={sensor?.measured_at ?? sensor?.received_at ?? null}
            now={now}
            calibrating={calibrateMotion.isPending}
            notice={motionNotice}
            onCalibrate={() => calibrateMotion.mutate()}
          />
        )}
        {data && view === "clima" && (
          <>

            {/* Configuração, quando ainda falta a credencial */}
            {!configured && (
              <section className="mt-5 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-5">
                <h1 className="flex items-center gap-2 text-lg font-bold">
                  <KeyRound size={19} aria-hidden className="text-[var(--accent)]" />
                  Ligar a leitura do sensor
                </h1>
                <p className="mt-2 text-sm text-[var(--dim)]">
                  Usuário e senha da credencial{" "}
                  <span className="num">esp32-clima</span> do MQTTY (os do{" "}
                  <span className="num">secrets.h</span>).
                </p>
                {isOwner ? (
                  configForm
                ) : (
                  <p className="mt-3 text-sm text-[var(--dim)]">
                    Só o dono do painel pode colar a credencial.
                  </p>
                )}
              </section>
            )}

            {/* Erro de leitura / aguardando, dito com todas as letras */}
            {configured && readingStatus && readingStatus !== "ok" && readingMessage && (
              <p
                role="status"
                className="mt-5 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-4 py-3 text-sm leading-relaxed"
              >
                {readingMessage}
              </p>
            )}

            {/* Aguardando primeira leitura */}
            {configured && !sensor && readingStatus !== "auth-error" && readingStatus !== "no-permission" && (
              <section className="mt-5 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-5">
                <h2 className="text-lg font-bold">Aguardando a primeira leitura</h2>
                <p className="num mt-2 text-sm text-[var(--dim)]">
                  Ouvindo esp32-clima/state · confira no Monitor Serial:
                  [BME280], [WiFi] e [MQTT] conectado.
                </p>
              </section>
            )}

            {/* Sensor não respondeu */}
            {reading && !reading.sensorOk && (
              <section className="mt-5 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-5">
                <h2 className="text-lg font-bold">Placa viva, sensor sem responder</h2>
                <p className="mt-2 text-sm text-[var(--dim)]">
                  Confira 3V3, GND, SDA no GPIO8, SCL no GPIO9 e a linha{" "}
                  <span className="num">[BME280]</span> no Monitor Serial.
                </p>
              </section>
            )}

            {/* Leitura velha com placa online: aviso visível, valores
                continuam na tela como os últimos recebidos. */}
            {availability === "online" && sensorStale && sensor && (
              <p
                role="status"
                className="mt-5 rounded-xl border bg-[var(--surface)] px-4 py-3 text-sm leading-relaxed"
                style={{ borderColor: "var(--accent)" }}
              >
                Leitura de há{" "}
                {readingAgeLabel(sensor.reading_age_s ?? 0)} — a placa
                consta online, mas não publica leitura nova; os valores
                abaixo são os últimos recebidos.
              </p>
            )}

            {/* Valores */}
            {hasValues && reading && (
              <>
                {availability === "offline" && (
                  <p className="mt-5 rounded-xl border border-[var(--border)] bg-[var(--surface)] px-4 py-3 text-sm">
                    Placa <strong>offline</strong> — última leitura{" "}
                    {relativeLabel(
                      sensor?.measured_at ?? sensor?.received_at ?? null,
                      now,
                    )}
                    .
                  </p>
                )}

                <section className="mt-5 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-5 pb-5 pt-4">
                  <div className="flex items-baseline justify-between gap-3">
                    <h2 className="flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-[var(--dim)]">
                      <Thermometer size={16} aria-hidden className="text-[var(--temp)]" />
                      Temperatura
                    </h2>
                    <DeltaLabel
                      delta={hourDelta(history, (p) => p.temperatureC)}
                      unit="°C"
                      digits={1}
                    />
                  </div>
                  <p className="num mt-1 text-[var(--temp)]">
                    <span className="text-7xl font-semibold leading-none">
                      {fmt(reading.temperatureC ?? 0, 1)}
                    </span>
                    <span className="ml-1 text-3xl font-medium">°C</span>
                  </p>

                  <div className="mt-5 grid grid-cols-2 gap-4">
                    <div>
                      <h3 className="flex items-center gap-1.5 text-sm font-semibold uppercase tracking-wide text-[var(--dim)]">
                        <Droplets size={15} aria-hidden className="text-[var(--hum)]" />
                        Umidade
                      </h3>
                      <p className="num mt-1 text-[var(--hum)]">
                        <span className="text-4xl font-semibold">
                          {fmt(reading.humidityPct ?? 0, 1)}
                        </span>
                        <span className="ml-0.5 text-xl">%</span>
                      </p>
                      <DeltaLabel
                        delta={hourDelta(history, (p) => p.humidityPct)}
                        unit="%"
                        digits={1}
                      />
                    </div>
                    <div>
                      <h3 className="flex items-center gap-1.5 text-sm font-semibold uppercase tracking-wide text-[var(--dim)]">
                        <Gauge size={15} aria-hidden className="text-[var(--press)]" />
                        Pressão
                      </h3>
                      <p className="num mt-1 text-[var(--press)]">
                        <span className="text-4xl font-semibold">
                          {fmt(reading.pressureHpa ?? 0, 1)}
                        </span>
                        <span className="ml-1 text-base">hPa</span>
                      </p>
                      <DeltaLabel
                        delta={hourDelta(history, (p) => p.pressureHpa)}
                        unit="hPa"
                        digits={1}
                      />
                      <PressureTrend history={history} />
                    </div>
                  </div>

                  <div className="mt-5 grid grid-cols-2 gap-4 border-t border-[var(--border)] pt-4">
                    <div>
                      <h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-[var(--dim)]">
                        <Mountain size={14} aria-hidden />
                        Altitude estimada
                      </h3>
                      <p className="num mt-1 text-xl">
                        {reading.altitudeM !== null
                          ? `${fmt(reading.altitudeM, 1)} m`
                          : "—"}
                      </p>
                    </div>
                    <div>
                      <h3 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-[var(--dim)]">
                        <CloudRainWind size={14} aria-hidden />
                        Ponto de orvalho
                      </h3>
                      <p className="num mt-1 text-xl">
                        {fmt(
                          dewPointC(
                            reading.temperatureC ?? 0,
                            Math.max(1, reading.humidityPct ?? 1),
                          ),
                          1,
                        )}{" "}
                        °C
                      </p>
                    </div>
                  </div>
                </section>

              </>
            )}

            {/* Iluminação ambiente do LDR (firmware v1.5.0, entrou via
                OTA em 2027-01-01): percentual atual com selo honesto —
                sem calibração válida o número é só a fração bruta do
                sensor, e o cartão diz isso. Botões de calibração só
                para o dono, pelo mesmo caminho de comando. */}
            {configured && reading && (
              <section className="mt-5 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-5">
                <div className="flex items-center justify-between gap-3">
                  <h2 className="flex items-center gap-2 text-sm font-semibold uppercase tracking-wide text-[var(--dim)]">
                    <Sun size={16} aria-hidden className="text-[var(--light)]" />
                    Iluminação
                  </h2>
                  {reading.lightCalibrated !== null && (
                    <span
                      className="rounded-full border border-[var(--border)] px-2 py-0.5 text-[11px] font-bold"
                      style={{
                        color: reading.lightCalibrated
                          ? "var(--ok)"
                          : "var(--accent)",
                      }}
                    >
                      {reading.lightCalibrated
                        ? "calibrada"
                        : "sem calibração"}
                    </span>
                  )}
                </div>
                {reading.lightPct !== null ? (
                  <>
                    <p className="num mt-2 text-[var(--light)]">
                      <span className="text-5xl font-semibold leading-none">
                        {fmt(reading.lightPct, 1)}
                      </span>
                      <span className="ml-1 text-2xl font-medium">%</span>
                    </p>
                    <div
                      className="mt-3 h-2 overflow-hidden rounded-full bg-[var(--surface-2)]"
                      role="img"
                      aria-label={`Iluminação em ${fmt(reading.lightPct, 1)} por cento${reading.lightCalibrated ? ", calibrada" : ", sem calibração (percentual bruto do sensor)"}`}
                    >
                      <div
                        className="h-full rounded-full bg-[var(--light)] transition-[width] duration-500"
                        style={{
                          width: `${Math.min(100, Math.max(0, reading.lightPct))}%`,
                        }}
                      />
                    </div>
                    <p className="mt-2 text-xs text-[var(--dim)]">
                      {reading.lightCalibrated
                        ? "0% é o escuro calibrado, 100% a luz total calibrada."
                        : "Percentual bruto do sensor, ainda sem calibração: calibre o escuro e o claro para virar luz de verdade."}
                      {reading.lightRaw !== null &&
                        ` Sensor bruto: ${reading.lightRaw.toLocaleString("pt-BR")} de 4.095.`}
                    </p>
                  </>
                ) : (
                  <p className="mt-2 text-sm text-[var(--dim)]">
                    A placa ainda não informa a iluminação — isso vem com
                    o firmware v1.5.0 (LDR no GPIO4).
                  </p>
                )}
                {isOwner && (
                  <>
                    <div
                      className="mt-4 grid grid-cols-2 gap-3"
                      role="group"
                      aria-label="Calibrar a iluminação no escuro ou no claro"
                    >
                      <button
                        type="button"
                        disabled={calibrateLight.isPending}
                        onClick={() => calibrateLight.mutate("dark")}
                        className="flex items-center justify-center gap-2 rounded-xl border border-[var(--border)] bg-[var(--surface-2)] px-4 py-3 font-bold disabled:opacity-60"
                      >
                        <Moon size={17} aria-hidden />
                        {calibrateLight.isPending && lightMode === "dark"
                          ? "Calibrando…"
                          : "Calibrar escuro"}
                      </button>
                      <button
                        type="button"
                        disabled={calibrateLight.isPending}
                        onClick={() => calibrateLight.mutate("light")}
                        className="flex items-center justify-center gap-2 rounded-xl border border-[var(--border)] bg-[var(--surface-2)] px-4 py-3 font-bold disabled:opacity-60"
                      >
                        <Sun size={17} aria-hidden />
                        {calibrateLight.isPending && lightMode === "light"
                          ? "Calibrando…"
                          : "Calibrar claro"}
                      </button>
                    </div>
                    <p className="mt-3 text-xs leading-relaxed text-[var(--dim)]">
                      Para calibrar: deixe o sensor no escuro total, toque
                      “Calibrar escuro” e mantenha assim até confirmar;
                      depois luz total no sensor e “Calibrar claro”. A
                      calibração fica guardada na placa. Também dá para
                      pedir por voz: “calibra o escuro”.
                    </p>
                    {lightNotice && (
                      <p role="status" className="mt-3 text-sm leading-relaxed">
                        {lightNotice}
                      </p>
                    )}
                    <div className="mt-3">
                      {confirmLightReset ? (
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm">
                            Apagar a calibração guardada na placa?
                          </span>
                          <button
                            type="button"
                            onClick={() => calibrateLight.mutate("reset")}
                            disabled={calibrateLight.isPending}
                            className="rounded-xl bg-[var(--danger)] px-3 py-2 text-sm font-bold text-white disabled:opacity-60"
                          >
                            {calibrateLight.isPending &&
                            lightMode === "reset"
                              ? "Apagando…"
                              : "Apagar"}
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmLightReset(false)}
                            className="rounded-xl border border-[var(--border)] px-3 py-2 text-sm font-semibold"
                          >
                            Cancelar
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmLightReset(true)}
                          disabled={calibrateLight.isPending}
                          className="text-sm font-semibold text-[var(--danger)] disabled:opacity-60"
                        >
                          Apagar calibração
                        </button>
                      )}
                    </div>
                  </>
                )}
              </section>
            )}

            {/* Histórico em duas camadas: minuto/30 dias + hora/3 anos */}
            {(configured || data.historyInfo.samples > 0) && (
              <section className="mt-5 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-5">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <h2 className="text-sm font-semibold uppercase tracking-wide text-[var(--dim)]">
                    Histórico
                  </h2>
                  <div className="flex flex-wrap gap-1" role="group" aria-label="Janela do histórico">
                    {PERIODS.map(({ key, label }) => (
                      <button
                        key={key}
                        type="button"
                        aria-pressed={period === key}
                        onClick={() => {
                          // Trocar de janela não mexe na resolução
                          // escolhida (era o "pus 1 min e apareceu
                          // média de 5 min").
                          cancelPreview();
                          setPeriod(key);
                          setWindowEndMs(null);
                        }}
                        className={`rounded-full px-3 py-1.5 text-xs font-semibold ${
                          period === key
                            ? "bg-[var(--surface-2)] text-[var(--text)] ring-1 ring-[var(--border)]"
                            : "text-[var(--dim)]"
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="mb-3 mt-3 flex flex-wrap gap-1" role="group" aria-label="Grandeza do gráfico">
                  {(Object.keys(METRICS) as Metric[]).map((key) => (
                    <button
                      key={key}
                      type="button"
                      aria-pressed={metric === key}
                      onClick={() => setMetric(key)}
                      className={`rounded-full px-3 py-1.5 text-xs font-semibold ${
                        metric === key
                          ? "bg-[var(--surface-2)] text-[var(--text)] ring-1 ring-[var(--border)]"
                          : "text-[var(--dim)]"
                      }`}
                    >
                      {METRICS[key].label}
                    </button>
                  ))}
                </div>
                <div className="mb-3 flex flex-wrap items-center gap-1" role="group" aria-label="Resolução do gráfico">
                    <span className="mr-1 text-xs font-semibold text-[var(--dim)]">
                      Resolução
                    </span>
                    {RESOLUTIONS.map((option) => (
                      <button
                        key={option}
                        type="button"
                        aria-pressed={bucket === option}
                        onClick={() => {
                          cancelPreview();
                          setBucket(option);
                        }}
                        className={`rounded-full px-3 py-1.5 text-xs font-semibold ${
                          bucket === option
                            ? "bg-[var(--surface-2)] text-[var(--text)] ring-1 ring-[var(--border)]"
                            : "text-[var(--dim)]"
                        }`}
                      >
                        {bucketLabel(option)}
                      </button>
                    ))}
                </div>
                {/* Navegação no tempo: intervalo exibido + voltar/
                    avançar uma janela + Agora. Fica visível mesmo
                    numa janela sem leitura, para nunca prender o
                    Paulo no passado. */}
                <div className="mb-3 rounded-xl bg-[var(--surface-2)] px-3 py-2.5">
                  <p className="num text-center text-[13px] font-semibold">
                    {windowLabel(displayedStartMs, displayedEndMs)}{" "}
                    <span
                      className="ml-1 inline-block rounded-full border border-[var(--border)] px-2 py-0.5 align-middle text-[11px] font-bold"
                      style={{
                        color: isLiveWindow
                          ? "var(--ok)"
                          : "var(--accent)",
                      }}
                    >
                      {isLiveWindow ? "ao vivo" : "histórico"}
                    </span>
                    {historyQuery.isFetching &&
                      !historyQuery.isPending &&
                      dragEndMs === null && (
                      <span className="font-normal text-[var(--dim)]">
                        {" "}
                        · carregando…
                      </span>
                    )}
                  </p>
                  <div className="mt-2 flex items-center justify-between gap-2">
                    <button
                      type="button"
                      aria-label={`Voltar uma janela de ${periodConfig.label} no histórico`}
                      title="Voltar uma janela (tecla ← no gráfico)"
                      onClick={() => stepWindow(-1)}
                      disabled={!canGoBack}
                      className="inline-flex items-center gap-1 rounded-full border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-xs font-semibold disabled:opacity-40"
                    >
                      <ChevronLeft size={14} aria-hidden />
                      Voltar
                    </button>
                    <button
                      type="button"
                      aria-label="Voltar para agora, a janela ao vivo"
                      title="Voltar para agora (tecla Home no gráfico)"
                      onClick={() => {
                        cancelPreview();
                        setWindowEndMs(null);
                      }}
                      disabled={isLiveWindow}
                      className="rounded-full border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-xs font-semibold disabled:opacity-40"
                    >
                      Agora
                    </button>
                    <button
                      type="button"
                      aria-label={`Avançar uma janela de ${periodConfig.label} no histórico`}
                      title="Avançar uma janela (tecla → no gráfico)"
                      onClick={() => stepWindow(1)}
                      disabled={isLiveWindow}
                      className="inline-flex items-center gap-1 rounded-full border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-xs font-semibold disabled:opacity-40"
                    >
                      Avançar
                      <ChevronRight size={14} aria-hidden />
                    </button>
                  </div>
                </div>
                {historyQuery.isPending && !historyQuery.data ? (
                  <p className="text-sm text-[var(--dim)]">Carregando o histórico…</p>
                ) : historyQuery.error && !historyQuery.data ? (
                  <p role="alert" className="text-sm text-[var(--danger)]">
                    {historyQuery.error instanceof Error &&
                    historyQuery.error.message
                      ? historyQuery.error.message
                      : "Não consegui carregar o histórico agora."}
                  </p>
                ) : historyQuery.data &&
                  (historyQuery.data.points.length > 0 ||
                    dragEndMs !== null) ? (
                  <>
                    {historyQuery.error && (
                      <p role="alert" className="mb-2 text-sm text-[var(--danger)]">
                        {historyQuery.error instanceof Error &&
                        historyQuery.error.message
                          ? historyQuery.error.message
                          : "Não consegui atualizar o histórico agora."}
                      </p>
                    )}
                    <div
                      tabIndex={0}
                      role="group"
                      aria-label="Gráfico do histórico. Arraste para os lados para ver o histórico anterior ou avançar, com os dados e as escalas acompanhando o arrasto e parando onde soltar, ou use as teclas de seta para voltar e avançar uma janela e Home para voltar para agora."
                      onKeyDown={onChartKeyDown}
                      className="rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
                    >
                      <TrendChart
                        data={historyQuery.data}
                        metric={metric}
                        period={period}
                        minEndMs={
                          oldestMs !== null
                            ? oldestMs + periodConfig.windowMs
                            : null
                        }
                        onPanPreview={onPanPreview}
                        onPanEnd={onPanEnd}
                      />
                    </div>
                    <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
                      <p className="num text-xs text-[var(--dim)]">
                        {historyQuery.data.samples.toLocaleString("pt-BR")}{" "}
                        {historyQuery.data.samples === 1
                          ? "leitura"
                          : "leituras"}{" "}
                        neste intervalo
                        {historyQuery.data.source === "hourly" &&
                          " · agregados por hora"}
                      </p>
                      <button
                        type="button"
                        onClick={exportCsv}
                        disabled={historyQuery.data.points.length === 0}
                        className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border)] px-3 py-1.5 text-xs font-semibold disabled:opacity-40"
                      >
                        <Download size={13} aria-hidden />
                        Exportar CSV
                      </button>
                    </div>
                  </>
                ) : (
                  <>
                    <p className="text-sm text-[var(--dim)]">
                      {isLiveWindow
                        ? "Sem leitura nesta janela ainda."
                        : "Sem leitura gravada neste intervalo. Volte mais ou aperte Agora."}
                    </p>
                    {/* O quadro do dia fica sempre embaixo, mesmo
                        numa janela vazia: dia do fim da janela. */}
                    {historyQuery.data && (
                      <div className="mt-3 rounded-xl bg-[var(--surface-2)] px-3 py-2.5">
                        <DailyStats
                          day={
                            historyQuery.data.daily.find(
                              (d) =>
                                d.date ===
                                saoPauloDateFormat.format(
                                  new Date(displayedEndMs),
                                ),
                            ) ?? null
                          }
                          dateKey={saoPauloDateFormat.format(
                            new Date(displayedEndMs),
                          )}
                        />
                      </div>
                    )}
                  </>
                )}
                <p className="num mt-3 border-t border-[var(--border)] pt-3 text-xs text-[var(--dim)]">
                  1 leitura/min por 30 dias · agregados por hora por 3 anos
                  · buraco = sem leitura
                  {data.historyInfo.minuteSamples > 0 &&
                    data.historyInfo.minuteOldestAt && (
                      <>
                        {" · "}
                        {data.historyInfo.minuteSamples.toLocaleString("pt-BR")}{" "}
                        {data.historyInfo.minuteSamples === 1
                          ? "leitura"
                          : "leituras"}{" "}
                        desde{" "}
                        {new Date(
                          data.historyInfo.minuteOldestAt,
                        ).toLocaleString("pt-BR", {
                          day: "2-digit",
                          month: "2-digit",
                          hour: "2-digit",
                          minute: "2-digit",
                        })}
                        {data.historyInfo.hourlyHours > 0 &&
                          ` · ${data.historyInfo.hourlyHours.toLocaleString("pt-BR")} ${data.historyInfo.hourlyHours === 1 ? "hora agregada" : "horas agregadas"}`}
                        .
                      </>
                    )}
                </p>
              </section>
            )}

            {/* Modo noturno (firmware v1.6.0, Paulo 2027-01-01): único
                controle deste cartão, em destaque. Os botões
                Ligar/Desligar e o status do display da estação saíram
                a pedido do Paulo — o modo noturno substitui essa
                função no painel. O modo mostrado é o night_mode real
                da placa, com ativo/inativo (night_active); sem esses
                campos (placa na v1.5.0), diz que aguarda a v1.6.0 e
                desabilita os botões. */}
            {configured && isOwner && (
              <section className="mt-5 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-5">
                <div className="flex items-center justify-between gap-3">
                  <h2 className="flex items-center gap-2.5 text-base font-bold">
                    <span
                      className={`flex h-9 w-9 items-center justify-center rounded-full ${
                        reading?.nightActive
                          ? "bg-[var(--accent)] text-[var(--on-accent)]"
                          : "bg-[var(--surface-2)] text-[var(--accent)]"
                      }`}
                    >
                      <Moon size={18} aria-hidden />
                    </span>
                    Modo noturno
                  </h2>
                  <span
                    className={`rounded-full px-3 py-1.5 text-sm font-semibold ${
                      reading?.nightActive
                        ? "bg-[var(--accent)] text-[var(--on-accent)]"
                        : "bg-[var(--surface-2)] text-[var(--dim)]"
                    }`}
                  >
                    {setNightMode.isPending
                      ? "Aplicando…"
                      : !reading
                        ? "Sem leitura"
                        : reading.nightMode === null
                          ? "Aguardando v1.6.0"
                          : `${
                              reading.nightMode === "auto"
                                ? "Automático"
                                : reading.nightMode === "on"
                                  ? "Ligado"
                                  : "Desligado"
                            }${
                              reading.nightActive === true
                                ? " · ativo agora"
                                : reading.nightActive === false
                                  ? " · inativo"
                                  : ""
                            }`}
                  </span>
                </div>
                <div
                  className="mt-4 grid grid-cols-3 gap-2"
                  role="group"
                  aria-label="Modo noturno da estação: automático, ligado ou desligado"
                >
                  {(
                    [
                      ["auto", "Automático"],
                      ["on", "Ligado"],
                      ["off", "Desligado"],
                    ] as const
                  ).map(([mode, label]) => (
                    <button
                      key={mode}
                      type="button"
                      aria-pressed={reading?.nightMode === mode}
                      disabled={
                        setNightMode.isPending ||
                        !reading ||
                        reading.nightMode === null
                      }
                      onClick={() => setNightMode.mutate(mode)}
                      className={`flex items-center justify-center rounded-xl px-2 py-3.5 text-sm font-bold disabled:opacity-60 ${
                        reading?.nightMode === mode
                          ? "bg-[var(--accent)] text-[var(--on-accent)]"
                          : "border border-[var(--border)] bg-[var(--surface-2)]"
                      }`}
                    >
                      {setNightMode.isPending && nightTarget === mode
                        ? "Aplicando…"
                        : label}
                    </button>
                  ))}
                </div>
                {nightNotice && (
                  <p role="status" className="mt-3 text-sm leading-relaxed">
                    {nightNotice}
                  </p>
                )}
                <p className="mt-3 text-xs leading-relaxed text-[var(--dim)]">
                  {!reading
                    ? "Ainda sem leitura da placa para saber o modo noturno dela. "
                    : reading.nightMode === null
                      ? `A placa${reading.firmware ? ` está na v${reading.firmware} e` : ""} ainda não informa o modo noturno — aguardando firmware v1.6.0. Os botões liberam quando ela voltar nessa versão. `
                      : ""}
                  No automático, entra sozinho quando a iluminação
                  calibrada fica abaixo de 5% por 30 s e sai acima de
                  10% por 10 s. No noturno, o OLED fica no brilho
                  mínimo e o LED de publicação apaga. Também dá para
                  pedir por voz: “liga o modo noturno”.
                </p>
              </section>
            )}

            {/* Saúde da placa: recolhível, fechada por padrão. Campos
                da v0.2.0 só aparecem quando a placa publica; na v0.1.0
                ficam os existentes e um aviso curto. */}
            {reading && isOwner && (
              <section className="mt-5 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-5">
                <div className="flex items-center justify-between gap-3">
                  <h2 className="flex items-center gap-2 text-sm font-semibold">
                    <Activity size={15} aria-hidden className="text-[var(--dim)]" />
                    Saúde da placa
                  </h2>
                  <button
                    type="button"
                    aria-expanded={showHealth}
                    onClick={() => setShowHealth((v) => !v)}
                    className="rounded-full border border-[var(--border)] px-3 py-1.5 text-xs font-semibold"
                  >
                    {showHealth ? "Fechar" : "Abrir"}
                  </button>
                </div>
                {showHealth && (
                  <>
                    <dl className="mt-4 grid grid-cols-2 gap-x-4 gap-y-3">
                      {(
                        [
                          [
                            "Firmware",
                            reading.firmware,
                          ],
                          [
                            "Saúde",
                            reading.health
                              ? healthLabel(reading.health)
                              : null,
                          ],
                          [
                            "Atualização (OTA)",
                            reading.ota
                              ? otaLabel(reading.ota, reading.otaProgress)
                              : null,
                          ],
                          [
                            "Erro do OTA",
                            reading.ota === "error" ? reading.otaError : null,
                          ],
                          [
                            "Idade da leitura",
                            sensor?.reading_age_s != null
                              ? readingAgeLabel(sensor.reading_age_s)
                              : reading.readingAgeS !== null
                                ? readingAgeLabel(reading.readingAgeS)
                                : null,
                          ],
                          [
                            "Credenciais",
                            reading.secretsSource
                              ? secretsSourceLabel(reading.secretsSource)
                              : null,
                          ],
                          [
                            "Iluminação (bruta)",
                            reading.lightRaw !== null
                              ? `${reading.lightRaw.toLocaleString("pt-BR")} de 4.095`
                              : null,
                          ],
                          [
                            "Calibração da luz",
                            reading.lightCalibrated !== null
                              ? reading.lightCalibrated
                                ? "válida (escuro e claro)"
                                : "sem calibração completa"
                              : null,
                          ],
                          [
                            "Temperatura do chip",
                            reading.chipTempC !== null
                              ? `${fmt(reading.chipTempC, 1)} °C`
                              : null,
                          ],
                          [
                            "Último reinício",
                            reading.resetReason
                              ? resetReasonLabel(reading.resetReason)
                              : null,
                          ],
                          [
                            "Wi-Fi (sinal)",
                            reading.rssiDbm !== null
                              ? `${reading.rssiDbm} dBm`
                              : null,
                          ],
                          [
                            "Canal Wi-Fi",
                            reading.wifiChannel !== null
                              ? String(reading.wifiChannel)
                              : null,
                          ],
                          ["IP", reading.ip],
                          [
                            "Ligada há",
                            uptimeLabel(reading.uptimeS),
                          ],
                          [
                            "Heap livre",
                            reading.heapFree !== null
                              ? `${fmt(reading.heapFree / 1024, 0)} KB`
                              : null,
                          ],
                          [
                            "Reconecções MQTT",
                            reading.mqttReconnects !== null
                              ? String(reading.mqttReconnects)
                              : null,
                          ],
                          [
                            "Reconecções Wi-Fi",
                            reading.wifiReconnects !== null
                              ? String(reading.wifiReconnects)
                              : null,
                          ],
                          [
                            "Erros do sensor",
                            reading.sensorErrors !== null
                              ? String(reading.sensorErrors)
                              : null,
                          ],
                          [
                            "Leitura nº",
                            reading.sequence !== null
                              ? String(reading.sequence)
                              : null,
                          ],
                          [
                            "Publica a cada",
                            reading.intervalS !== null
                              ? `${reading.intervalS} s`
                              : null,
                          ],
                          ["BME280 em", reading.i2cAddress],
                          ["Horário da placa", clockLabel(reading.epoch)],
                          [
                            "Leitura do painel",
                            data.live.readingDurationMs !== null
                              ? `${fmt(data.live.readingDurationMs / 1000, 1)} s`
                              : null,
                          ],
                        ] as [string, string | null][]
                      )
                        .filter(([, value]) => value !== null)
                        .map(([label, value]) => (
                          <div key={label}>
                            <dt className="text-xs text-[var(--dim)]">{label}</dt>
                            <dd className="num mt-0.5 break-all text-sm font-semibold">
                              {value}
                            </dd>
                          </div>
                        ))}
                    </dl>
                    {reading.firmware === null &&
                      reading.chipTempC === null &&
                      reading.resetReason === null && (
                        <p className="mt-4 text-xs text-[var(--dim)]">
                          Chip, reinício, reconecções e firmware aparecem
                          após gravar a v0.2.0.
                        </p>
                      )}
                  </>
                )}
              </section>
            )}

            {/* Configuração (trocar/apagar credencial) */}
            {configured && isOwner && (
              <section className="mt-6 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-5">
                <div className="flex items-center justify-between gap-3">
                  <h2 className="flex items-center gap-2 text-sm font-semibold">
                    <KeyRound size={15} aria-hidden className="text-[var(--dim)]" />
                    Credencial esp32-clima
                  </h2>
                  <button
                    type="button"
                    aria-expanded={showConfig}
                    onClick={() => setShowConfig((v) => !v)}
                    className="rounded-full border border-[var(--border)] px-3 py-1.5 text-xs font-semibold"
                  >
                    {showConfig ? "Fechar" : "Trocar ou apagar"}
                  </button>
                </div>
                <p className="num mt-1 text-xs text-[var(--dim)]">
                  usuário {data.live.username ?? "—"} · senha guardada só no servidor
                </p>
                {showConfig && (
                  <>
                    {configForm}
                    <div className="mt-4 border-t border-[var(--border)] pt-4">
                      {confirmDelete ? (
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm">Apagar a credencial e desligar a leitura?</span>
                          <button
                            type="button"
                            onClick={() => deleteConfig.mutate()}
                            disabled={deleteConfig.isPending}
                            className="rounded-xl bg-[var(--danger)] px-3 py-2 text-sm font-bold text-white disabled:opacity-60"
                          >
                            {deleteConfig.isPending ? "Apagando…" : "Apagar"}
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDelete(false)}
                            className="rounded-xl border border-[var(--border)] px-3 py-2 text-sm font-semibold"
                          >
                            Cancelar
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmDelete(true)}
                          className="text-sm font-semibold text-[var(--danger)]"
                        >
                          Apagar credencial e desligar a leitura
                        </button>
                      )}
                    </div>
                  </>
                )}
              </section>
            )}
          </>
        )}
      </main>
    </div>
  );
}
