// Painel do Clima ESP32 — actions.
//
// Mostly read-only by the owner's decision: the MQTTY HTTP
// token stays with the radio, so this Space subscribes, in the backend,
// to the retained esp32-clima/state + esp32-clima/availability topics
// using the esp32-clima credential o dono pastes into the panel
// (saveLiveConfig, owner only). The one exception, at his request on
// ("desliga o display" by voice, and the same control in the
// panel): setDisplay publishes display=on/off to esp32-clima/cmd with
// that same credential over MQTT — no HTTP token involved — and
// confirms through the display_on the board republishes. No other
// command is published. The password stays server-side and is never
// returned to the browser. Same one-reader gate as Controle do Rádio:
// MQTTY refuses connections (code 3) when connects come too fast or
// device slots fill, so one lease holder connects at a time, starts are
// paced, and failures back off instead of hammering the broker. The
// display command shares that gate and client ID.

import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import {
  and,
  asc,
  desc,
  eq,
  gte,
  isNotNull,
  isNull,
  lt,
  lte,
  or,
  sql,
} from "drizzle-orm";
import { privileged } from "@space/privileged";
import * as schema from "./schema";

// The board's retained state JSON (firmware v0.1.0; v0.2.0 adds the
// board-health fields below), normalized and validated on the way in
// and on the way out so a corrupt row can never pose as a real reading.
// sensorOk=false is a real state (board up, sensor silent) and carries
// no temperature/humidity/pressure. Health fields default to null so
// payloads stored by v0.1.0 still parse — absent means "firmware does
// not publish it yet", never an invented value.
const readingSchema = z.object({
  sensorOk: z.boolean(),
  sensor: z.string().max(64).nullable(),
  i2cAddress: z.string().max(16).nullable(),
  temperatureC: z.number().min(-40).max(85).nullable(),
  humidityPct: z.number().min(0).max(100).nullable(),
  pressureHpa: z.number().min(300).max(1100).nullable(),
  altitudeM: z.number().min(-500).max(9000).nullable(),
  intervalS: z.number().int().min(1).max(86400).nullable(),
  sequence: z.number().int().min(0).nullable(),
  epoch: z.number().int().min(0).nullable(),
  rssiDbm: z.number().int().min(-120).max(0).nullable(),
  uptimeS: z.number().int().min(0).nullable(),
  heapFree: z.number().int().min(0).nullable(),
  // Board health (firmware v0.2.0+): chip temperature, last reset
  // reason, reconnect/error counters, Wi-Fi channel/IP, firmware.
  chipTempC: z.number().min(-40).max(150).nullable().default(null),
  resetReason: z.string().max(64).nullable().default(null),
  mqttReconnects: z.number().int().min(0).nullable().default(null),
  wifiReconnects: z.number().int().min(0).nullable().default(null),
  sensorErrors: z.number().int().min(0).nullable().default(null),
  wifiChannel: z.number().int().min(1).max(165).nullable().default(null),
  ip: z.string().max(45).nullable().default(null),
  firmware: z.string().max(32).nullable().default(null),
  // OLED SSD1306 on/off as the board last applied it (firmware
  // v1.2.0+). Null on older firmware: unknown, never assumed.
  displayOn: z.boolean().nullable().default(null),
});

// esp_reset_reason_t codes, if the firmware publishes the numeric code
// instead of a name; the client translates the name to plain Portuguese.
const RESET_REASON_BY_CODE: Record<number, string> = {
  0: "UNKNOWN",
  1: "POWERON",
  2: "EXT",
  3: "SW",
  4: "PANIC",
  5: "INT_WDT",
  6: "TASK_WDT",
  7: "WDT",
  8: "DEEPSLEEP",
  9: "BROWNOUT",
  10: "SDIO",
  11: "USB",
  12: "JTAG",
  13: "EFUSE",
  14: "POWER_GLITCH",
  15: "CPU_LOCKUP",
};

type Reading = z.infer<typeof readingSchema>;

function parseReadingPayload(payload: string): Reading | null {
  let raw: unknown;
  try {
    raw = JSON.parse(payload);
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const num = (v: unknown): number | null =>
    typeof v === "number" && Number.isFinite(v) ? v : null;
  const int = (v: unknown): number | null => {
    const n = num(v);
    return n === null ? null : Math.round(n);
  };
  const str = (v: unknown, max: number): string | null =>
    typeof v === "string" && v.length > 0 ? v.slice(0, max) : null;

  const temperatureC = num(r.temperature_c);
  const humidityPct = num(r.humidity_pct);
  const pressureHpa = num(r.pressure_hpa);
  // Firmware says sensor_ok explicitly; older payloads without it count
  // as ok only when the three values are actually there.
  const sensorOk =
    typeof r.sensor_ok === "boolean"
      ? r.sensor_ok
      : temperatureC !== null && humidityPct !== null && pressureHpa !== null;
  if (sensorOk && (temperatureC === null || humidityPct === null || pressureHpa === null)) {
    return null;
  }
  const candidate: Reading = {
    sensorOk,
    sensor: str(r.sensor, 64),
    i2cAddress: str(r.i2c_address, 16),
    temperatureC: sensorOk ? temperatureC : null,
    humidityPct: sensorOk ? humidityPct : null,
    pressureHpa: sensorOk ? pressureHpa : null,
    altitudeM: sensorOk ? num(r.altitude_m ?? r.altitude_m_estimate) : null,
    intervalS: int(r.interval_s ?? r.publish_interval_s),
    sequence: int(r.sequence),
    epoch: int(r.epoch),
    rssiDbm: int(r.rssi_dbm),
    uptimeS: int(r.uptime_s),
    heapFree: int(r.heap_free ?? r.free_heap),
    chipTempC: num(r.chip_temp_c),
    resetReason:
      str(r.reset_reason, 64) ??
      (int(r.reset_reason) !== null
        ? (RESET_REASON_BY_CODE[int(r.reset_reason) ?? -1] ?? null)
        : null),
    mqttReconnects: int(r.mqtt_reconnects),
    wifiReconnects: int(r.wifi_reconnects),
    sensorErrors: int(r.sensor_errors),
    wifiChannel: int(r.wifi_channel),
    ip: str(r.ip, 45),
    firmware: str(r.firmware, 32),
    displayOn: typeof r.display_on === "boolean" ? r.display_on : null,
  };
  const parsed = readingSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

function requireOwner(ctx: Ctx) {
  if (!ctx.viewer?.isOwner) {
    throw new Error("Só o dono do painel pode fazer isso.");
  }
}

// Driving the physical board (the display command) is for o dono in the
// panel or Amora acting for him with a verified local delegate identity
// — the same gate as Controle do Rádio's sendCommand. Viewerless
// callers are refused: a signed-out guest has no verified identity
// either, so absence of a viewer proves nothing.
function requireOwnerOrAgent(ctx: Ctx) {
  const viewer = ctx.viewer;
  const isOwnerAgent =
    viewer?.source === "local" && viewer.delegate === "agent";
  if (!viewer?.isOwner && !isOwnerAgent) {
    throw new Error("Só o dono do painel pode comandar o display.");
  }
}

// History design: sample the retained state once per
// clock minute into a rolling 30-day buffer (~43,200 rows max). The
// unique sample_minute index makes every writer — panel refresh, status
// re-read, the every-minute background recorder — race safely for the
// same minute; exactly one row lands. Anything older than 30 days is
// pruned on each sample attempt. Minutes without a row are honest gaps.
const HISTORY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const HISTORY_RETURNED = 180;
// A retained reading older than this (by the board's own NTP epoch) is
// stale — the board stopped publishing — so it is never sampled as if it
// were a fresh minute. The board publishes every 10s by default.
const SAMPLE_MAX_EPOCH_AGE_S = 120;

async function pruneHistory(ctx: Ctx, now: Date) {
  const db = ctx.db<typeof schema>();
  await db
    .delete(schema.readings)
    .where(
      lt(schema.readings.receivedAt, new Date(now.getTime() - HISTORY_RETENTION_MS)),
    );
  // Hourly layer: rolling 3 years.
  const hourlyCutoff = new Date(now);
  hourlyCutoff.setFullYear(hourlyCutoff.getFullYear() - 3);
  await db
    .delete(schema.hourlyAggregates)
    .where(lt(schema.hourlyAggregates.hourStart, hourlyCutoff));
}

// Tries to record this minute's sample from a board reading. Returns
// true only when this call actually inserted the row.
async function recordSampleIfDue(
  ctx: Ctx,
  board: Reading,
  availability: "online" | "offline" | null,
  now: Date,
): Promise<boolean> {
  if (
    !board.sensorOk ||
    board.temperatureC === null ||
    board.humidityPct === null ||
    board.pressureHpa === null ||
    availability === "offline"
  ) {
    return false;
  }
  if (
    board.epoch !== null &&
    board.epoch > 1_000_000_000 &&
    now.getTime() / 1000 - board.epoch > SAMPLE_MAX_EPOCH_AGE_S
  ) {
    return false;
  }
  const db = ctx.db<typeof schema>();
  // Same publish (sequence + epoch) as the last sample: the board has
  // not published anything new, so this minute stays a gap instead of
  // duplicating a stale value.
  if (board.sequence !== null && board.epoch !== null) {
    const [last] = await db
      .select()
      .from(schema.readings)
      .where(isNotNull(schema.readings.sampleMinute))
      .orderBy(desc(schema.readings.id))
      .limit(1);
    if (last && last.sequence === board.sequence && last.epoch === board.epoch) {
      return false;
    }
  }
  const inserted = await db
    .insert(schema.readings)
    .values({
      sequence: board.sequence,
      epoch: board.epoch,
      temperatureC: board.temperatureC,
      humidityPct: board.humidityPct,
      pressureHpa: board.pressureHpa,
      sampleMinute: Math.floor(now.getTime() / 60000),
      receivedAt: now,
    })
    .onConflictDoNothing()
    .returning({ id: schema.readings.id });
  if (inserted.length > 0) {
    // Feed the hourly layer (3-year retention) with the same sample.
    const hourStart = new Date(Math.floor(now.getTime() / 3600000) * 3600000);
    const agg = schema.hourlyAggregates;
    await db
      .insert(agg)
      .values({
        hourStart,
        samples: 1,
        temperatureSum: board.temperatureC,
        temperatureMin: board.temperatureC,
        temperatureMax: board.temperatureC,
        humiditySum: board.humidityPct,
        humidityMin: board.humidityPct,
        humidityMax: board.humidityPct,
        pressureSum: board.pressureHpa,
        pressureMin: board.pressureHpa,
        pressureMax: board.pressureHpa,
      })
      .onConflictDoUpdate({
        target: agg.hourStart,
        set: {
          samples: sql`${agg.samples} + 1`,
          temperatureSum: sql`${agg.temperatureSum} + ${board.temperatureC}`,
          temperatureMin: sql`min(${agg.temperatureMin}, ${board.temperatureC})`,
          temperatureMax: sql`max(${agg.temperatureMax}, ${board.temperatureC})`,
          humiditySum: sql`${agg.humiditySum} + ${board.humidityPct}`,
          humidityMin: sql`min(${agg.humidityMin}, ${board.humidityPct})`,
          humidityMax: sql`max(${agg.humidityMax}, ${board.humidityPct})`,
          pressureSum: sql`${agg.pressureSum} + ${board.pressureHpa}`,
          pressureMin: sql`min(${agg.pressureMin}, ${board.pressureHpa})`,
          pressureMax: sql`max(${agg.pressureMax}, ${board.pressureHpa})`,
        },
      });
  }
  await pruneHistory(ctx, now);
  return inserted.length > 0;
}

async function loadStatus(ctx: Ctx) {
  const db = ctx.db<typeof schema>();
  const [config] = await db
    .select()
    .from(schema.liveConfig)
    .where(eq(schema.liveConfig.id, 1));
  const [saved] = await db
    .select()
    .from(schema.sensorState)
    .where(eq(schema.sensorState.id, 1));
  const [reading] = await db
    .select()
    .from(schema.liveStatus)
    .where(eq(schema.liveStatus.id, 1));
  const [reader] = await db
    .select()
    .from(schema.readerState)
    .where(eq(schema.readerState.id, 1));
  const nextRetryMs = Math.max(
    reader?.nextAllowedAt?.getTime() ?? 0,
    reader?.backoffUntil?.getTime() ?? 0,
  );
  let board: Reading | null = null;
  if (saved) {
    try {
      const parsed = readingSchema.safeParse(JSON.parse(saved.payload));
      if (parsed.success) board = parsed.data;
    } catch {
      board = null;
    }
  }
  const historyDesc = await db
    .select()
    .from(schema.readings)
    .orderBy(desc(schema.readings.id))
    .limit(HISTORY_RETURNED);
  const [buffer] = await db
    .select({
      samples: sql<number>`count(*)`,
      // Only rows sampled by the 1-per-minute design (legacy rows from
      // before it have sample_minute NULL and are not counted here).
      minuteSamples: sql<number>`count(case when ${schema.readings.sampleMinute} is not null then 1 end)`,
      minuteOldestMs: sql<number | null>`min(case when ${schema.readings.sampleMinute} is not null then ${schema.readings.receivedAt} end)`,
      oldestMs: sql<number | null>`min(${schema.readings.receivedAt})`,
      newestMs: sql<number | null>`max(${schema.readings.receivedAt})`,
    })
    .from(schema.readings);
  const [hourlyBuffer] = await db
    .select({
      hours: sql<number>`count(*)`,
      oldestMs: sql<number | null>`min(${schema.hourlyAggregates.hourStart})`,
    })
    .from(schema.hourlyAggregates);
  const isOwner = Boolean(ctx.viewer?.isOwner);
  return {
    live: {
      configured: Boolean(config),
      isOwner,
      // Username only for the owner; the password never leaves the backend.
      username: isOwner ? (config?.username ?? null) : null,
      readingStatus: reading?.status ?? null,
      readingMessage: reading?.message ?? null,
      readingCheckedAt: reading ? reading.checkedAt.toISOString() : null,
      readingDurationMs: reading?.durationMs ?? null,
      nextRetryAt:
        nextRetryMs > Date.now() ? new Date(nextRetryMs).toISOString() : null,
    },
    sensor: board
      ? {
          // Board-health diagnostics (RSSI, uptime, heap, chip
          // temperature, reset reason, counters, channel/IP, firmware)
          // are owner-only.
          reading: isOwner
            ? board
            : {
                ...board,
                rssiDbm: null,
                uptimeS: null,
                heapFree: null,
                chipTempC: null,
                resetReason: null,
                mqttReconnects: null,
                wifiReconnects: null,
                sensorErrors: null,
                wifiChannel: null,
                ip: null,
                firmware: null,
              },
          availability: saved?.availability ?? null,
          received_at: saved ? saved.receivedAt.toISOString() : null,
        }
      : null,
    history: historyDesc
      .slice()
      .reverse()
      .map((row) => ({
        received_at: row.receivedAt.toISOString(),
        epoch: row.epoch,
        temperatureC: row.temperatureC,
        humidityPct: row.humidityPct,
        pressureHpa: row.pressureHpa,
      })),
    historyInfo: {
      samples: buffer?.samples ?? 0,
      oldestAt:
        buffer?.oldestMs != null
          ? new Date(buffer.oldestMs).toISOString()
          : null,
      newestAt:
        buffer?.newestMs != null
          ? new Date(buffer.newestMs).toISOString()
          : null,
      retentionDays: 30,
      sampleIntervalMinutes: 1,
      minuteSamples: buffer?.minuteSamples ?? 0,
      minuteOldestAt:
        buffer?.minuteOldestMs != null
          ? new Date(buffer.minuteOldestMs).toISOString()
          : null,
      hourlyHours: hourlyBuffer?.hours ?? 0,
      hourlyOldestAt:
        hourlyBuffer?.oldestMs != null
          ? new Date(hourlyBuffer.oldestMs).toISOString()
          : null,
      hourlyRetentionYears: 3,
    },
  };
}

const statusResponse = z.object({
  live: z.object({
    configured: z.boolean(),
    isOwner: z.boolean(),
    username: z.string().nullable(),
    readingStatus: z
      .enum([
        "ok",
        "auth-error",
        "no-permission",
        "no-state",
        "network-error",
        "timeout",
        "broker-busy",
      ])
      .nullable(),
    readingMessage: z.string().nullable(),
    readingCheckedAt: z.string().nullable(),
    readingDurationMs: z.number().nullable(),
    nextRetryAt: z.string().nullable(),
  }),
  sensor: z
    .object({
      reading: readingSchema,
      availability: z.enum(["online", "offline"]).nullable(),
      received_at: z.string().nullable(),
    })
    .nullable(),
  history: z.array(
    z.object({
      received_at: z.string(),
      epoch: z.number().nullable(),
      temperatureC: z.number(),
      humidityPct: z.number(),
      pressureHpa: z.number(),
    }),
  ),
  historyInfo: z.object({
    samples: z.number(),
    oldestAt: z.string().nullable(),
    newestAt: z.string().nullable(),
    retentionDays: z.number(),
    sampleIntervalMinutes: z.number(),
    minuteSamples: z.number(),
    minuteOldestAt: z.string().nullable(),
    hourlyHours: z.number(),
    hourlyOldestAt: z.string().nullable(),
    hourlyRetentionYears: z.number(),
  }),
});

type RefreshResult = {
  status:
    | "ok"
    | "auth-error"
    | "no-permission"
    | "no-state"
    | "network-error"
    | "timeout"
    | "broker-busy"
    | "not-configured"
    | "throttled";
  message: string;
  checked_at: string | null;
  duration_ms: number | null;
  next_retry_ms: number;
};

// ---- The one-reader gate (same design as Controle do Rádio) ----
//
// The sensor publishes every 10s by default, so a 5s pace (12 connects
// a minute, well under MQTTY's reconnect-loop limit) keeps the screen
// at most ~5-10s behind the board, sustainably.
const PACE_MS = 5000;
const LEASE_MS = 15000;

function backoffMsFor(
  status: RefreshResult["status"],
  consecutiveFailures: number,
): number {
  const step = Math.max(0, consecutiveFailures - 1);
  switch (status) {
    case "broker-busy":
      return Math.min(60000, 5000 * 2 ** step);
    case "auth-error":
    case "no-permission":
      // Only o dono fixing the credential helps, and MQTTY locks out
      // after repeated failed logins: 30s doubling to 2min.
      return Math.min(120000, 30000 * 2 ** step);
    case "network-error":
    case "timeout":
      return Math.min(30000, 5000 * 2 ** step);
    default:
      return 0;
  }
}

let refreshInFlight: Promise<RefreshResult> | null = null;

async function performRefresh(
  ctx: Ctx,
  force: boolean,
): Promise<RefreshResult> {
  if (refreshInFlight) return refreshInFlight;
  const run = performRefreshGated(ctx, force);
  refreshInFlight = run;
  try {
    return await run;
  } finally {
    if (refreshInFlight === run) refreshInFlight = null;
  }
}

async function performRefreshGated(
  ctx: Ctx,
  force: boolean,
): Promise<RefreshResult> {
  const db = ctx.db<typeof schema>();
  const [config] = await db
    .select()
    .from(schema.liveConfig)
    .where(eq(schema.liveConfig.id, 1));
  if (!config) {
    return {
      status: "not-configured",
      message:
        "Falta colar o usuário e a senha da credencial esp32-clima na configuração do painel.",
      checked_at: null,
      duration_ms: null,
      next_retry_ms: PACE_MS,
    };
  }
  await db
    .insert(schema.readerState)
    .values({ id: 1 })
    .onConflictDoNothing();

  // `force` (manual retry, right after saving a credential) skips pacing
  // only — never the lease and never a backoff.
  const token = crypto.randomUUID();
  const now = new Date();
  const conditions = [
    eq(schema.readerState.id, 1),
    or(
      isNull(schema.readerState.leaseExpiresAt),
      lt(schema.readerState.leaseExpiresAt, now),
    ),
    or(
      isNull(schema.readerState.backoffUntil),
      lte(schema.readerState.backoffUntil, now),
    ),
  ];
  if (!force) {
    conditions.push(
      or(
        isNull(schema.readerState.nextAllowedAt),
        lte(schema.readerState.nextAllowedAt, now),
      ),
    );
  }
  const startedAt = Date.now();
  const acquired = await db
    .update(schema.readerState)
    .set({
      leaseHolder: token,
      leaseExpiresAt: new Date(startedAt + LEASE_MS),
      nextAllowedAt: new Date(startedAt + PACE_MS),
    })
    .where(and(...conditions))
    .returning({ id: schema.readerState.id });

  if (acquired.length === 0) {
    const [reader] = await db
      .select()
      .from(schema.readerState)
      .where(eq(schema.readerState.id, 1));
    const waitUntil = Math.max(
      reader?.nextAllowedAt?.getTime() ?? 0,
      reader?.backoffUntil?.getTime() ?? 0,
    );
    const leaseActive =
      reader?.leaseExpiresAt != null &&
      reader.leaseExpiresAt.getTime() > Date.now();
    if (leaseActive) {
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 300));
        const [current] = await db
          .select()
          .from(schema.readerState)
          .where(eq(schema.readerState.id, 1));
        if (
          !current?.leaseExpiresAt ||
          current.leaseExpiresAt.getTime() <= Date.now()
        ) {
          break;
        }
      }
    }
    const [reading] = await db
      .select()
      .from(schema.liveStatus)
      .where(eq(schema.liveStatus.id, 1));
    const nextRetryMs = Math.max(250, waitUntil - Date.now());
    if (reader?.backoffUntil && reader.backoffUntil.getTime() > Date.now()) {
      return {
        status:
          reading?.status === "broker-busy" ||
          reading?.status === "auth-error" ||
          reading?.status === "no-permission"
            ? reading.status
            : "throttled",
        message:
          reading?.message ??
          "Esperando o intervalo de segurança antes da próxima leitura.",
        checked_at: reading ? reading.checkedAt.toISOString() : null,
        duration_ms: reading?.durationMs ?? null,
        next_retry_ms: nextRetryMs,
      };
    }
    return {
      status: "throttled",
      message: reading?.message ?? "Leitura recente reaproveitada.",
      checked_at: reading ? reading.checkedAt.toISOString() : null,
      duration_ms: reading?.durationMs ?? null,
      next_retry_ms: nextRetryMs,
    };
  }

  // We hold the lease: the single MQTT connection.
  let status: RefreshResult["status"] = "network-error";
  let message = "A leitura do sensor falhou antes de responder.";
  let durationMs: number | null = null;
  const checkedAt = new Date();
  try {
    const result = await ctx.executePrivileged(privileged.readSensorState, {
      username: config.username,
      password: config.password,
    });
    durationMs = Date.now() - startedAt;
    status = result.outcome;
    message = result.message;
    const board = result.statePayload
      ? parseReadingPayload(result.statePayload)
      : null;
    if (result.statePayload && !board) {
      status = "no-state";
      message =
        "A placa publicou uma leitura que o painel não conseguiu interpretar. Se repetir, me avise.";
    }
    if (board) {
      const payload = JSON.stringify(board);
      await db
        .insert(schema.sensorState)
        .values({
          id: 1,
          payload,
          availability: result.availability,
          receivedAt: checkedAt,
        })
        .onConflictDoUpdate({
          target: schema.sensorState.id,
          set: {
            payload,
            availability: result.availability,
            receivedAt: checkedAt,
          },
        });
      // History: at most one sampled row per clock minute (unique
      // sample_minute), 30-day rolling prune inside. Offline boards and
      // stale retained readings leave an honest gap.
      await recordSampleIfDue(ctx, board, result.availability, checkedAt);
    } else if (result.availability !== null) {
      await db
        .update(schema.sensorState)
        .set({ availability: result.availability })
        .where(eq(schema.sensorState.id, 1));
    }
  } catch (error) {
    durationMs = Date.now() - startedAt;
    status = "network-error";
    message = `A leitura do sensor falhou: ${
      error instanceof Error ? error.message : String(error)
    }`;
  }

  const [reader] = await db
    .select()
    .from(schema.readerState)
    .where(eq(schema.readerState.id, 1));
  const failures =
    status === "ok" ? 0 : (reader?.consecutiveFailures ?? 0) + 1;
  const backoffMs = backoffMsFor(status, failures);
  const backoffUntil =
    backoffMs > 0 ? new Date(Date.now() + backoffMs) : null;
  await db
    .insert(schema.liveStatus)
    .values({
      id: 1,
      status: status as typeof schema.liveStatus.$inferInsert.status,
      message,
      durationMs,
      checkedAt,
    })
    .onConflictDoUpdate({
      target: schema.liveStatus.id,
      set: {
        status: status as typeof schema.liveStatus.$inferInsert.status,
        message,
        durationMs,
        checkedAt,
      },
    });
  await db
    .update(schema.readerState)
    .set({
      leaseHolder: null,
      leaseExpiresAt: null,
      consecutiveFailures: failures,
      backoffUntil,
    })
    .where(
      and(
        eq(schema.readerState.id, 1),
        eq(schema.readerState.leaseHolder, token),
      ),
    );
  ctx.invalidateQueries();
  return {
    status,
    message,
    checked_at: checkedAt.toISOString(),
    duration_ms: durationMs,
    next_retry_ms: Math.max(
      250,
      startedAt + PACE_MS - Date.now(),
      backoffUntil ? backoffUntil.getTime() - Date.now() : 0,
    ),
  };
}

// ---- The display command ----
//
// Publishes display=on/off through the same one-connection gate as the
// reader (same fixed client ID — a second simultaneous connection would
// take over the first). A tap or a voice request should not wait out
// the read pacing, so pacing is skipped, but the lease and any backoff
// are honored, and the command connection itself re-arms the pacing so
// the next read does not connect right on its heels. Commands are
// serialized: on-then-off quickly applies in order, never interleaved.
type DisplayCommandResult = {
  ok: boolean;
  confirmed: boolean;
  displayOn: boolean | null;
  status:
    | "ok"
    | "sent-unconfirmed"
    | "board-offline"
    | "auth-error"
    | "no-permission"
    | "network-error"
    | "timeout"
    | "broker-busy"
    | "not-configured"
    | "throttled";
  message: string;
  checked_at: string;
};

let displayCommandChain: Promise<unknown> = Promise.resolve();

function performDisplayCommand(
  ctx: Ctx,
  on: boolean,
): Promise<DisplayCommandResult> {
  const run = displayCommandChain.then(() =>
    performDisplayCommandGated(ctx, on),
  );
  displayCommandChain = run.catch(() => undefined);
  return run;
}

async function performDisplayCommandGated(
  ctx: Ctx,
  on: boolean,
): Promise<DisplayCommandResult> {
  const db = ctx.db<typeof schema>();
  const checkedAt = new Date();
  const [config] = await db
    .select()
    .from(schema.liveConfig)
    .where(eq(schema.liveConfig.id, 1));
  if (!config) {
    return {
      ok: false,
      confirmed: false,
      displayOn: null,
      status: "not-configured",
      message:
        "Falta colar o usuário e a senha da credencial esp32-clima na configuração do painel para comandar o display.",
      checked_at: checkedAt.toISOString(),
    };
  }
  await db
    .insert(schema.readerState)
    .values({ id: 1 })
    .onConflictDoNothing();

  // Acquire the lease, waiting briefly for an in-flight read (about a
  // second) instead of failing the tap; a backoff is honored at once.
  const token = crypto.randomUUID();
  const deadline = Date.now() + 6000;
  let startedAt = Date.now();
  for (;;) {
    const now = new Date();
    startedAt = now.getTime();
    const acquired = await db
      .update(schema.readerState)
      .set({
        leaseHolder: token,
        leaseExpiresAt: new Date(startedAt + LEASE_MS + 10000),
        nextAllowedAt: new Date(startedAt + PACE_MS),
      })
      .where(
        and(
          eq(schema.readerState.id, 1),
          or(
            isNull(schema.readerState.leaseExpiresAt),
            lt(schema.readerState.leaseExpiresAt, now),
          ),
          or(
            isNull(schema.readerState.backoffUntil),
            lte(schema.readerState.backoffUntil, now),
          ),
        ),
      )
      .returning({ id: schema.readerState.id });
    if (acquired.length > 0) break;
    const [reader] = await db
      .select()
      .from(schema.readerState)
      .where(eq(schema.readerState.id, 1));
    if (reader?.backoffUntil && reader.backoffUntil.getTime() > Date.now()) {
      const waitS = Math.max(
        1,
        Math.ceil((reader.backoffUntil.getTime() - Date.now()) / 1000),
      );
      return {
        ok: false,
        confirmed: false,
        displayOn: null,
        status: "throttled",
        message: `Esperando o intervalo de segurança do MQTTY (cerca de ${waitS} s) antes de comandar o display. Peça de novo em seguida.`,
        checked_at: new Date().toISOString(),
      };
    }
    if (Date.now() >= deadline) {
      return {
        ok: false,
        confirmed: false,
        displayOn: null,
        status: "throttled",
        message:
          "O painel está no meio de uma leitura do sensor e o comando do display não entrou. Peça de novo.",
        checked_at: new Date().toISOString(),
      };
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }

  let status: DisplayCommandResult["status"] = "network-error";
  let message = "O comando do display falhou antes de responder.";
  let displayOn: boolean | null = null;
  let durationMs: number | null = null;
  try {
    const result = await ctx.executePrivileged(
      privileged.sendDisplayCommand,
      { username: config.username, password: config.password, on },
    );
    durationMs = Date.now() - startedAt;
    status = result.outcome;
    message = result.message;
    displayOn = result.displayOn;
    const board = result.statePayload
      ? parseReadingPayload(result.statePayload)
      : null;
    if (board) {
      displayOn = board.displayOn;
      const payload = JSON.stringify(board);
      await db
        .insert(schema.sensorState)
        .values({
          id: 1,
          payload,
          availability: result.availability,
          receivedAt: checkedAt,
        })
        .onConflictDoUpdate({
          target: schema.sensorState.id,
          set: {
            payload,
            availability: result.availability,
            receivedAt: checkedAt,
          },
        });
      await recordSampleIfDue(ctx, board, result.availability, checkedAt);
    } else if (result.availability !== null) {
      await db
        .update(schema.sensorState)
        .set({ availability: result.availability })
        .where(eq(schema.sensorState.id, 1));
    }
  } catch (error) {
    durationMs = Date.now() - startedAt;
    status = "network-error";
    message = `O comando do display falhou: ${
      error instanceof Error ? error.message : String(error)
    }`;
  }

  // Broker reachable and credential accepted (even if the board is
  // offline or did not confirm) clears the failure streak; real
  // connection/credential failures back off like a failed read.
  const reachable =
    status === "ok" ||
    status === "sent-unconfirmed" ||
    status === "board-offline";
  const [reader] = await db
    .select()
    .from(schema.readerState)
    .where(eq(schema.readerState.id, 1));
  const failures = reachable ? 0 : (reader?.consecutiveFailures ?? 0) + 1;
  const backoffMs = reachable
    ? 0
    : backoffMsFor(status as RefreshResult["status"], failures);
  const backoffUntil =
    backoffMs > 0 ? new Date(Date.now() + backoffMs) : null;
  const liveStatusValue = (
    reachable ? "ok" : status
  ) as typeof schema.liveStatus.$inferInsert.status;
  await db
    .insert(schema.liveStatus)
    .values({
      id: 1,
      status: liveStatusValue,
      message,
      durationMs,
      checkedAt,
    })
    .onConflictDoUpdate({
      target: schema.liveStatus.id,
      set: { status: liveStatusValue, message, durationMs, checkedAt },
    });
  await db
    .update(schema.readerState)
    .set({
      leaseHolder: null,
      leaseExpiresAt: null,
      consecutiveFailures: failures,
      backoffUntil,
    })
    .where(
      and(
        eq(schema.readerState.id, 1),
        eq(schema.readerState.leaseHolder, token),
      ),
    );
  ctx.invalidateQueries();
  return {
    ok: status === "ok" || status === "sent-unconfirmed",
    confirmed: status === "ok",
    displayOn,
    status,
    message,
    checked_at: checkedAt.toISOString(),
  };
}

// A stale-state refresh may be triggered by any getClimateStatus caller,
// deliberately (same reasoning as Controle do Rádio): Amora's action
// calls do not arrive with a verifiable owner identity, and an
// owner-only gate would leave her reading a frozen sensor. This grants
// no new information — the reading is already returned to every caller —
// and the gate bounds the cost to one short read-only subscription per
// pacing interval, whoever asks. Saving/deleting the credential and the
// manual refresh remain owner-only.

// History periods and chart resolutions. Two layers: minute samples
// retained 30 days; hourly aggregates retained 3 years. The panel UI
// offers 1h/12h/24h/7d windows that o dono pans back through time; the longer periods stay available to
// action callers. A panned window that starts before the minute
// layer's 30-day horizon is served from the hourly layer instead
// (bucket clamped to at least 1h), so old history stays complete
// rather than half gap. Stats (min/max/average, sample count) always
// come from the raw layer rows, never from the bucketed points.
// Panel resolutions: 1, 5 and 15 minutes and
// 1 hour, the same in every UI window — switching window never
// resets the chosen resolution. The 1-day resolution he asked for
// was eliminated right after, at his request, and 10 minutes became
// 15; daily buckets remain
// only in the long agent-only periods (30d/1y/3y), not in the panel.
const HISTORY_PERIODS = {
  "1h": {
    windowMs: 60 * 60 * 1000,
    source: "minute",
    buckets: [1, 5, 15, 60],
    defaultBucket: 1,
  },
  "12h": {
    windowMs: 12 * 60 * 60 * 1000,
    source: "minute",
    buckets: [1, 5, 15, 60],
    defaultBucket: 5,
  },
  "24h": {
    windowMs: 24 * 60 * 60 * 1000,
    source: "minute",
    buckets: [1, 5, 15, 60],
    defaultBucket: 5,
  },
  "7d": {
    windowMs: 7 * 24 * 60 * 60 * 1000,
    source: "minute",
    buckets: [1, 5, 15, 60],
    defaultBucket: 60,
  },
  "30d": {
    windowMs: HISTORY_RETENTION_MS,
    source: "minute",
    buckets: [1, 5, 15, 60, 360, 1440],
    defaultBucket: 60,
  },
  "1y": {
    windowMs: 365 * 24 * 60 * 60 * 1000,
    source: "hourly",
    buckets: [360, 1440, 10080],
    defaultBucket: 1440,
  },
  "3y": {
    windowMs: 3 * 365 * 24 * 60 * 60 * 1000,
    source: "hourly",
    buckets: [1440, 10080, 43200],
    defaultBucket: 10080,
  },
} as const;

type HistoryPeriod = keyof typeof HISTORY_PERIODS;

const metricStats = z.object({
  min: z.number().nullable(),
  max: z.number().nullable(),
  avg: z.number().nullable(),
});

const historyResponse = z.object({
  period: z.enum(["1h", "12h", "24h", "7d", "30d", "1y", "3y"]),
  source: z.enum(["minute", "hourly"]),
  bucketMinutes: z.number(),
  windowStart: z.string(),
  windowEnd: z.string(),
  // True when the window ends at the present (live); false for a
  // window panned into the past via endAtMs.
  isCurrent: z.boolean(),
  samples: z.number(),
  firstAt: z.string().nullable(),
  lastAt: z.string().nullable(),
  points: z.array(
    z.object({
      t: z.string(),
      temperatureC: z.number(),
      humidityPct: z.number(),
      pressureHpa: z.number(),
    }),
  ),
  stats: z.object({
    temperatureC: metricStats,
    humidityPct: metricStats,
    pressureHpa: metricStats,
  }),
  // When the period's raw minimum/maximum of each metric happened, so
  // the chart can mark them with their time. From
  // the minute layer the time is the sample's; from the hourly layer it
  // is the start of the hour that holds the extreme.
  extremes: z.object({
    temperatureC: z.object({
      min: z.object({ value: z.number(), at: z.string() }).nullable(),
      max: z.object({ value: z.number(), at: z.string() }).nullable(),
    }),
    humidityPct: z.object({
      min: z.object({ value: z.number(), at: z.string() }).nullable(),
      max: z.object({ value: z.number(), at: z.string() }).nullable(),
    }),
    pressureHpa: z.object({
      min: z.object({ value: z.number(), at: z.string() }).nullable(),
      max: z.object({ value: z.number(), at: z.string() }).nullable(),
    }),
  }),
  // Daily min/max/average per metric, for
  // every period — the cursor box shows the pointed day's extremes in
  // 1h and 24h too. Derived
  // from the hourly aggregates layer, grouped by calendar day in
  // America/Sao_Paulo. Days with no recorded hour simply have no entry
  // — an honest gap in the band, never an invented value. `partial`
  // marks the current day, still in progress.
  daily: z.array(
    z.object({
      date: z.string(),
      dayStart: z.string(),
      dayEnd: z.string(),
      partial: z.boolean(),
      samples: z.number(),
      hours: z.number(),
      temperatureC: metricStats,
      humidityPct: metricStats,
      pressureHpa: metricStats,
    }),
  ),
});

type DailyExtreme = z.infer<typeof historyResponse>["daily"][number];

// Calendar days are the owner's days: America/Sao_Paulo, not UTC. Hour
// buckets align with local midnight (whole-hour offset), so grouping
// hourly aggregates by their local date gives exact daily extremes.
const DAILY_TIME_ZONE = "America/Sao_Paulo";
const dailyDateFormat = new Intl.DateTimeFormat("en-CA", {
  timeZone: DAILY_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
const dailyPartsFormat = new Intl.DateTimeFormat("en-US", {
  timeZone: DAILY_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

function localDateKey(ms: number): string {
  return dailyDateFormat.format(new Date(ms));
}

// UTC instant of local midnight on the given YYYY-MM-DD date.
function localDayStartMs(dateKey: string): number {
  const [year = 1970, month = 1, day = 1] = dateKey.split("-").map(Number);
  const guess = Date.UTC(year, month - 1, day);
  const offsetAt = (ms: number): number => {
    const parts: Record<string, number> = {};
    for (const part of dailyPartsFormat.formatToParts(new Date(ms))) {
      if (part.type !== "literal") parts[part.type] = Number(part.value);
    }
    const asUtc = Date.UTC(
      parts.year ?? year,
      (parts.month ?? month) - 1,
      parts.day ?? day,
      parts.hour ?? 0,
      parts.minute ?? 0,
      parts.second ?? 0,
    );
    return asUtc - ms;
  };
  // Two passes so a DST transition near midnight still lands right.
  const first = guess - offsetAt(guess);
  return guess - offsetAt(first);
}

function nextDateKey(dateKey: string): string {
  const [year = 1970, month = 1, day = 1] = dateKey.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day + 1)).toISOString().slice(0, 10);
}

// Daily min/max/average for every local calendar day overlapping the
// window, from the hourly aggregates (true hourly extremes, weighted
// averages from sum + count). The fetch spans whole local days — from
// midnight of the window's first day to midnight after its last day,
// never past the present — so each day's extremes are the whole day's,
// not just the part inside the window, even for a window panned into
// the past. `partial` still means only the current day.
async function loadDailyExtremes(
  ctx: Ctx,
  windowStart: Date,
  windowEnd: Date,
  now: Date,
): Promise<DailyExtreme[]> {
  const db = ctx.db<typeof schema>();
  const agg = schema.hourlyAggregates;
  const fetchStart = new Date(localDayStartMs(localDateKey(windowStart.getTime())));
  const fetchEndExclusive = new Date(
    Math.min(
      now.getTime() + 1,
      localDayStartMs(nextDateKey(localDateKey(windowEnd.getTime()))),
    ),
  );
  const rows = await db
    .select()
    .from(agg)
    .where(
      and(gte(agg.hourStart, fetchStart), lt(agg.hourStart, fetchEndExclusive)),
    )
    .orderBy(agg.hourStart);
  type Acc = {
    samples: number;
    hours: number;
    temperatureSum: number;
    temperatureMin: number;
    temperatureMax: number;
    humiditySum: number;
    humidityMin: number;
    humidityMax: number;
    pressureSum: number;
    pressureMin: number;
    pressureMax: number;
  };
  const byDay = new Map<string, Acc>();
  for (const row of rows) {
    const date = localDateKey(row.hourStart.getTime());
    const acc = byDay.get(date);
    if (!acc) {
      byDay.set(date, {
        samples: row.samples,
        hours: 1,
        temperatureSum: row.temperatureSum,
        temperatureMin: row.temperatureMin,
        temperatureMax: row.temperatureMax,
        humiditySum: row.humiditySum,
        humidityMin: row.humidityMin,
        humidityMax: row.humidityMax,
        pressureSum: row.pressureSum,
        pressureMin: row.pressureMin,
        pressureMax: row.pressureMax,
      });
    } else {
      acc.samples += row.samples;
      acc.hours += 1;
      acc.temperatureSum += row.temperatureSum;
      acc.temperatureMin = Math.min(acc.temperatureMin, row.temperatureMin);
      acc.temperatureMax = Math.max(acc.temperatureMax, row.temperatureMax);
      acc.humiditySum += row.humiditySum;
      acc.humidityMin = Math.min(acc.humidityMin, row.humidityMin);
      acc.humidityMax = Math.max(acc.humidityMax, row.humidityMax);
      acc.pressureSum += row.pressureSum;
      acc.pressureMin = Math.min(acc.pressureMin, row.pressureMin);
      acc.pressureMax = Math.max(acc.pressureMax, row.pressureMax);
    }
  }
  return [...byDay.entries()].map(([date, acc]) => {
    const dayStartMs = localDayStartMs(date);
    const dayEndMs = localDayStartMs(nextDateKey(date));
    return {
      date,
      dayStart: new Date(dayStartMs).toISOString(),
      dayEnd: new Date(dayEndMs).toISOString(),
      partial: dayEndMs > now.getTime(),
      samples: acc.samples,
      hours: acc.hours,
      temperatureC: {
        min: acc.temperatureMin,
        max: acc.temperatureMax,
        avg: acc.samples > 0 ? acc.temperatureSum / acc.samples : null,
      },
      humidityPct: {
        min: acc.humidityMin,
        max: acc.humidityMax,
        avg: acc.samples > 0 ? acc.humiditySum / acc.samples : null,
      },
      pressureHpa: {
        min: acc.pressureMin,
        max: acc.pressureMax,
        avg: acc.samples > 0 ? acc.pressureSum / acc.samples : null,
      },
    };
  });
}

export const Actions = {
  getClimateStatus: defineAction({
    description:
      "Returns the last real reading from the owner's ESP32-S3 + BME280 sensor (temperature °C, humidity %, pressure hPa, estimated altitude, online/offline, when it was received), board health when the firmware publishes it (RSSI, uptime, heap; from firmware v0.2.0 also chip temperature °C, last reset reason, MQTT/Wi-Fi reconnect and sensor error counters, Wi-Fi channel/IP and firmware version — null while the board is on v0.1.0, and owner-only), recent history for trends, the history buffer summary (minute samples retained 30 days, hourly aggregates retained 3 years), and whether live MQTT reading is configured and healthy. History is sampled once per minute in the background; use getHistory for 1h/12h/24h/7d windows (pannable into the past with endAtMs; 30d/1y/3y also accepted). When the stored reading is stale it first re-reads the sensor live, so the answer is never frozen just because the panel screen is closed. The reading's displayOn says whether the station's OLED display is on (firmware v1.2.0+; null on older firmware) — use setDisplay when the owner asks to turn the display on or off, by voice or chat; that is the only command this Space sends. Values are stored and returned raw (full sensor resolution, so averages stay exact), but the display rule is that everything shown or spoken uses one decimal place only — round temperature, humidity, pressure, altitude and dew point to one decimal when reporting them.",
    request: z.object({}),
    response: statusResponse,
    privileged: [privileged.readSensorState],
    async handler(ctx): Promise<z.infer<typeof statusResponse>> {
      const db = ctx.db<typeof schema>();
      const [config] = await db
        .select()
        .from(schema.liveConfig)
        .where(eq(schema.liveConfig.id, 1));
      const [reading] = await db
        .select()
        .from(schema.liveStatus)
        .where(eq(schema.liveStatus.id, 1));
      const stale =
        !reading || Date.now() - reading.checkedAt.getTime() > PACE_MS;
      if (config && stale) {
        try {
          await performRefresh(ctx, false);
        } catch {
          // A failed refresh must not break the status answer.
        }
      }
      return loadStatus(ctx);
    },
  }),

  refreshSensorState: defineAction({
    description:
      "Reads the sensor board's real retained state (temperature, humidity, pressure, display on/off, online/offline) from MQTTY in the Space backend using the saved esp32-clima credential, stores it with its received time, and reports exactly why if the read fails. Owner only; this read never publishes.",
    request: z.object({ force: z.boolean().optional() }),
    response: z.object({
      status: z.enum([
        "ok",
        "auth-error",
        "no-permission",
        "no-state",
        "network-error",
        "timeout",
        "broker-busy",
        "not-configured",
        "throttled",
      ]),
      message: z.string(),
      checked_at: z.string().nullable(),
      duration_ms: z.number().nullable(),
      next_retry_ms: z.number(),
    }),
    privileged: [privileged.readSensorState],
    async handler(ctx, args): Promise<RefreshResult> {
      requireOwner(ctx);
      return performRefresh(ctx, args.force === true);
    },
  }),

  setDisplay: defineAction({
    description:
      "Turns the OLED display (SSD1306) on the owner's ESP32-S3 climate station on or off — use this when the owner asks, by voice or chat, to turn the station display on or off (\"desliga o display\", \"liga a telinha\"). Publishes display=on/off to esp32-clima/cmd from the Space backend with the saved esp32-clima credential, never retained, and waits for the board to confirm through display_on in its republished state (firmware v1.2.0+). Returns ok/confirmed, the board's confirmed displayOn (null when the firmware does not report it), and a Portuguese message saying exactly what happened — relay that outcome honestly: confirmed only when confirmed=true; board-offline means the command was not sent; sent-unconfirmed usually means older firmware. Owner or the owner's own agent only.",
    request: z.object({ on: z.boolean() }),
    response: z.object({
      ok: z.boolean(),
      confirmed: z.boolean(),
      displayOn: z.boolean().nullable(),
      status: z.enum([
        "ok",
        "sent-unconfirmed",
        "board-offline",
        "auth-error",
        "no-permission",
        "network-error",
        "timeout",
        "broker-busy",
        "not-configured",
        "throttled",
      ]),
      message: z.string(),
      checked_at: z.string(),
    }),
    privileged: [privileged.sendDisplayCommand],
    async handler(ctx, args): Promise<DisplayCommandResult> {
      requireOwnerOrAgent(ctx);
      return performDisplayCommand(ctx, args.on);
    },
  }),

  getHistory: defineAction({
    description:
      "Returns the owner's sensor history for a window (1h, 12h, 24h, 7d, 30d, 1y or 3y; the panel UI offers 1h/12h/24h/7d) with an optional chart resolution in minutes (bucketMinutes; the panel offers 1, 5, 15 and 60 in every window; sensible default per period) and an optional endAtMs (epoch ms) to pan the window into the past — omit it for the live window ending now; the response's isCurrent says which. Two layers: minute samples retained 30 days, hourly aggregates (avg/min/max) retained 3 years; a window starting before the minute layer's horizon is served from the hourly layer with bucketMinutes clamped to at least 60. Returns chart points (bucket averages), the raw sample count in the window, raw min/max/average per metric, when each metric's raw window minimum/maximum happened (extremes), and daily min/max/average per metric (temperature °C, humidity %, pressure hPa) by America/Sao_Paulo calendar day for every window, derived from the hourly aggregates; the current day is marked partial. Missing minutes/hours/days are real gaps (board offline or read failed) and are never interpolated. Values are raw/full-resolution; when reporting temperature, humidity or pressure to o dono, round to one decimal place.",
    request: z.object({
      period: z.enum(["1h", "12h", "24h", "7d", "30d", "1y", "3y"]),
      bucketMinutes: z.number().int().min(1).max(43200).optional(),
      endAtMs: z.number().int().positive().optional(),
    }),
    response: historyResponse,
    async handler(ctx, args): Promise<z.infer<typeof historyResponse>> {
      const db = ctx.db<typeof schema>();
      const config = HISTORY_PERIODS[args.period as HistoryPeriod];
      const now = new Date();
      // Window end: now for the live window, or the panned-to instant,
      // clamped to [3 years ago, now] — the hourly retention bound.
      const earliestEnd = new Date(now);
      earliestEnd.setFullYear(earliestEnd.getFullYear() - 3);
      const end = new Date(
        Math.min(
          now.getTime(),
          Math.max(earliestEnd.getTime(), args.endAtMs ?? now.getTime()),
        ),
      );
      const start = new Date(end.getTime() - config.windowMs);
      const isCurrent = end.getTime() >= now.getTime() - 60000;
      // A window reaching before the minute layer's 30-day horizon
      // comes from the hourly aggregates, complete but coarser.
      const source =
        config.source === "hourly" ||
        start.getTime() < now.getTime() - HISTORY_RETENTION_MS
          ? "hourly"
          : "minute";
      const pickedBucket =
        args.bucketMinutes !== undefined &&
        (config.buckets as readonly number[]).includes(args.bucketMinutes)
          ? args.bucketMinutes
          : config.defaultBucket;
      const bucketMinutes =
        source === "hourly" ? Math.max(60, pickedBucket) : pickedBucket;
      const bucketMs = bucketMinutes * 60000;
      // Buckets align to the owner's clock (America/Sao_Paulo, UTC-3, no
      // DST since 2019), so a 1-day resolution point is his calendar
      // day — the same day the daily min/average/max box shows — not
      // a UTC day starting at 21:00 local. The offset is a whole
      // multiple of every offered bucket, so finer resolutions keep
      // their alignment.
      const bucketOffsetMs = -3 * 60 * 60 * 1000;
      // Daily extremes for every window: the cursor box shows the
      // pointed day's min/average/max even in 1h and 24h.
      const daily = await loadDailyExtremes(ctx, start, end, now);

      if (source === "minute") {
        const bucketExpr = sql<number>`cast((${schema.readings.receivedAt} + ${bucketOffsetMs}) / ${bucketMs} as integer)`;
        const rows = await db
          .select({
            bucket: bucketExpr,
            tMs: sql<number>`avg(${schema.readings.receivedAt})`,
            temperatureC: sql<number>`avg(${schema.readings.temperatureC})`,
            humidityPct: sql<number>`avg(${schema.readings.humidityPct})`,
            pressureHpa: sql<number>`avg(${schema.readings.pressureHpa})`,
          })
          .from(schema.readings)
          .where(and(gte(schema.readings.receivedAt, start), lte(schema.readings.receivedAt, end)))
          .groupBy(bucketExpr)
          .orderBy(bucketExpr);
        const [stats] = await db
          .select({
            samples: sql<number>`count(*)`,
            firstMs: sql<number | null>`min(${schema.readings.receivedAt})`,
            lastMs: sql<number | null>`max(${schema.readings.receivedAt})`,
            tempMin: sql<number | null>`min(${schema.readings.temperatureC})`,
            tempMax: sql<number | null>`max(${schema.readings.temperatureC})`,
            tempAvg: sql<number | null>`avg(${schema.readings.temperatureC})`,
            humMin: sql<number | null>`min(${schema.readings.humidityPct})`,
            humMax: sql<number | null>`max(${schema.readings.humidityPct})`,
            humAvg: sql<number | null>`avg(${schema.readings.humidityPct})`,
            pressMin: sql<number | null>`min(${schema.readings.pressureHpa})`,
            pressMax: sql<number | null>`max(${schema.readings.pressureHpa})`,
            pressAvg: sql<number | null>`avg(${schema.readings.pressureHpa})`,
          })
          .from(schema.readings)
          .where(and(gte(schema.readings.receivedAt, start), lte(schema.readings.receivedAt, end)));
        const extremeOf = async (
          column:
            | typeof schema.readings.temperatureC
            | typeof schema.readings.humidityPct
            | typeof schema.readings.pressureHpa,
          order: typeof asc | typeof desc,
        ) => {
          const [row] = await db
            .select({ value: column, at: schema.readings.receivedAt })
            .from(schema.readings)
            .where(and(gte(schema.readings.receivedAt, start), lte(schema.readings.receivedAt, end)))
            .orderBy(order(column))
            .limit(1);
          return row ? { value: row.value, at: row.at.toISOString() } : null;
        };
        const extremes = {
          temperatureC: {
            min: await extremeOf(schema.readings.temperatureC, asc),
            max: await extremeOf(schema.readings.temperatureC, desc),
          },
          humidityPct: {
            min: await extremeOf(schema.readings.humidityPct, asc),
            max: await extremeOf(schema.readings.humidityPct, desc),
          },
          pressureHpa: {
            min: await extremeOf(schema.readings.pressureHpa, asc),
            max: await extremeOf(schema.readings.pressureHpa, desc),
          },
        };
        return {
          period: args.period,
          source: "minute",
          bucketMinutes,
          windowStart: start.toISOString(),
          windowEnd: end.toISOString(),
          isCurrent,
          samples: stats?.samples ?? 0,
          firstAt:
            stats?.firstMs != null ? new Date(stats.firstMs).toISOString() : null,
          lastAt:
            stats?.lastMs != null ? new Date(stats.lastMs).toISOString() : null,
          points: rows.map((row) => ({
            t: new Date(Math.round(row.tMs)).toISOString(),
            temperatureC: row.temperatureC,
            humidityPct: row.humidityPct,
            pressureHpa: row.pressureHpa,
          })),
          stats: {
            temperatureC: {
              min: stats?.tempMin ?? null,
              max: stats?.tempMax ?? null,
              avg: stats?.tempAvg ?? null,
            },
            humidityPct: {
              min: stats?.humMin ?? null,
              max: stats?.humMax ?? null,
              avg: stats?.humAvg ?? null,
            },
            pressureHpa: {
              min: stats?.pressMin ?? null,
              max: stats?.pressMax ?? null,
              avg: stats?.pressAvg ?? null,
            },
          },
          extremes,
          daily,
        };
      }

      // Hourly layer: weighted averages from sum + sample count, true
      // min/max from the hourly extremes.
      const agg = schema.hourlyAggregates;
      const bucketExpr = sql<number>`cast((${agg.hourStart} + ${bucketOffsetMs}) / ${bucketMs} as integer)`;
      const rows = await db
        .select({
          bucket: bucketExpr,
          tMs: sql<number>`avg(${agg.hourStart}) + 1800000`,
          temperatureC: sql<number>`sum(${agg.temperatureSum}) / sum(${agg.samples})`,
          humidityPct: sql<number>`sum(${agg.humiditySum}) / sum(${agg.samples})`,
          pressureHpa: sql<number>`sum(${agg.pressureSum}) / sum(${agg.samples})`,
        })
        .from(agg)
        .where(and(gte(agg.hourStart, start), lt(agg.hourStart, end)))
        .groupBy(bucketExpr)
        .orderBy(bucketExpr);
      const [stats] = await db
        .select({
          samples: sql<number>`coalesce(sum(${agg.samples}), 0)`,
          firstMs: sql<number | null>`min(${agg.hourStart})`,
          lastMs: sql<number | null>`max(${agg.hourStart})`,
          tempMin: sql<number | null>`min(${agg.temperatureMin})`,
          tempMax: sql<number | null>`max(${agg.temperatureMax})`,
          tempAvg: sql<number | null>`sum(${agg.temperatureSum}) / sum(${agg.samples})`,
          humMin: sql<number | null>`min(${agg.humidityMin})`,
          humMax: sql<number | null>`max(${agg.humidityMax})`,
          humAvg: sql<number | null>`sum(${agg.humiditySum}) / sum(${agg.samples})`,
          pressMin: sql<number | null>`min(${agg.pressureMin})`,
          pressMax: sql<number | null>`max(${agg.pressureMax})`,
          pressAvg: sql<number | null>`sum(${agg.pressureSum}) / sum(${agg.samples})`,
        })
        .from(agg)
        .where(and(gte(agg.hourStart, start), lt(agg.hourStart, end)));
      const hourlyExtremeOf = async (
        column:
          | typeof agg.temperatureMin
          | typeof agg.temperatureMax
          | typeof agg.humidityMin
          | typeof agg.humidityMax
          | typeof agg.pressureMin
          | typeof agg.pressureMax,
        order: typeof asc | typeof desc,
      ) => {
        const [row] = await db
          .select({ value: column, at: agg.hourStart })
          .from(agg)
          .where(and(gte(agg.hourStart, start), lt(agg.hourStart, end)))
          .orderBy(order(column))
          .limit(1);
        return row ? { value: row.value, at: row.at.toISOString() } : null;
      };
      const extremes = {
        temperatureC: {
          min: await hourlyExtremeOf(agg.temperatureMin, asc),
          max: await hourlyExtremeOf(agg.temperatureMax, desc),
        },
        humidityPct: {
          min: await hourlyExtremeOf(agg.humidityMin, asc),
          max: await hourlyExtremeOf(agg.humidityMax, desc),
        },
        pressureHpa: {
          min: await hourlyExtremeOf(agg.pressureMin, asc),
          max: await hourlyExtremeOf(agg.pressureMax, desc),
        },
      };
      return {
        period: args.period,
        source: "hourly",
        bucketMinutes,
        windowStart: start.toISOString(),
        windowEnd: end.toISOString(),
        isCurrent,
        samples: stats?.samples ?? 0,
        firstAt:
          stats?.firstMs != null ? new Date(stats.firstMs).toISOString() : null,
        lastAt:
          stats?.lastMs != null
            ? new Date(
                Math.min(end.getTime(), stats.lastMs + 3600000),
              ).toISOString()
            : null,
        points: rows.map((row) => ({
          t: new Date(Math.round(row.tMs)).toISOString(),
          temperatureC: row.temperatureC,
          humidityPct: row.humidityPct,
          pressureHpa: row.pressureHpa,
        })),
        stats: {
          temperatureC: {
            min: stats?.tempMin ?? null,
            max: stats?.tempMax ?? null,
            avg: stats?.tempAvg ?? null,
          },
          humidityPct: {
            min: stats?.humMin ?? null,
            max: stats?.humMax ?? null,
            avg: stats?.humAvg ?? null,
          },
          pressureHpa: {
            min: stats?.pressMin ?? null,
            max: stats?.pressMax ?? null,
            avg: stats?.pressAvg ?? null,
          },
        },
        extremes,
        daily,
      };
    },
  }),

  // The background recorder, scheduled every minute. Not owner-gated,
  // deliberately (same reasoning as the stale re-read in
  // getClimateStatus): the scheduler runs without an owner identity,
  // and this grants no new information or capability — it only samples
  // the same reading the status already returns, bounded to one row per
  // minute by the unique index and to the reader gate's pacing/backoff
  // whoever calls it. This recorder never publishes.
  recordHistorySample: defineAction({
    description:
      "Records one history sample (temperature, humidity, pressure) for the current minute into the rolling 30-day minute buffer and the current hour's aggregate (retained 3 years), reading the sensor's retained MQTT state in the backend with the saved esp32-clima credential. Scheduled every minute so history accumulates with the panel closed; if the board is offline, the sensor is silent, or the read fails, that minute stays an honest gap and the response says why. Also prunes minute samples older than 30 days and hourly aggregates older than 3 years.",
    request: z.object({}),
    response: z.object({
      sampled: z.boolean(),
      reason: z.enum([
        "recorded",
        "already-recorded",
        "not-configured",
        "board-offline",
        "sensor-silent",
        "stale-reading",
        "read-failed",
      ]),
      message: z.string(),
      samples: z.number(),
      checked_at: z.string(),
    }),
    privileged: [privileged.readSensorState],
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const now = new Date();
      await pruneHistory(ctx, now);
      const sampleMinute = Math.floor(now.getTime() / 60000);
      const countSamples = async () => {
        const [row] = await db
          .select({ samples: sql<number>`count(*)` })
          .from(schema.readings);
        return row?.samples ?? 0;
      };
      const minuteHasSample = async () => {
        const [row] = await db
          .select({ id: schema.readings.id })
          .from(schema.readings)
          .where(eq(schema.readings.sampleMinute, sampleMinute))
          .limit(1);
        return Boolean(row);
      };
      if (await minuteHasSample()) {
        return {
          sampled: true,
          reason: "already-recorded" as const,
          message: "Este minuto já tem leitura gravada no histórico.",
          samples: await countSamples(),
          checked_at: now.toISOString(),
        };
      }
      const [config] = await db
        .select()
        .from(schema.liveConfig)
        .where(eq(schema.liveConfig.id, 1));
      if (!config) {
        return {
          sampled: false,
          reason: "not-configured" as const,
          message:
            "Falta colar o usuário e a senha da credencial esp32-clima na configuração do painel.",
          samples: await countSamples(),
          checked_at: now.toISOString(),
        };
      }
      // Fresh read through the one-reader gate; performRefresh records
      // the minute's sample itself when the reading is real and fresh.
      let refresh: RefreshResult | null = null;
      try {
        refresh = await performRefresh(ctx, false);
      } catch {
        refresh = null;
      }
      if (await minuteHasSample()) {
        return {
          sampled: true,
          reason: "recorded" as const,
          message: "Leitura do minuto gravada no histórico (30 dias minuto a minuto, 3 anos por hora).",
          samples: await countSamples(),
          checked_at: new Date().toISOString(),
        };
      }
      // Throttled by pacing/lease: the stored state may still be fresh
      // enough to sample honestly (received seconds ago).
      const [saved] = await db
        .select()
        .from(schema.sensorState)
        .where(eq(schema.sensorState.id, 1));
      let board: Reading | null = null;
      if (saved) {
        try {
          const parsed = readingSchema.safeParse(JSON.parse(saved.payload));
          if (parsed.success) board = parsed.data;
        } catch {
          board = null;
        }
      }
      if (
        board &&
        saved &&
        Date.now() - saved.receivedAt.getTime() <= 90000 &&
        (await recordSampleIfDue(ctx, board, saved.availability, new Date()))
      ) {
        return {
          sampled: true,
          reason: "recorded" as const,
          message: "Leitura do minuto gravada no histórico (30 dias minuto a minuto, 3 anos por hora).",
          samples: await countSamples(),
          checked_at: new Date().toISOString(),
        };
      }
      const reason =
        saved?.availability === "offline"
          ? ("board-offline" as const)
          : board && !board.sensorOk
            ? ("sensor-silent" as const)
            : board
              ? ("stale-reading" as const)
              : ("read-failed" as const);
      const message =
        reason === "board-offline"
          ? "A placa consta offline; este minuto fica como buraco no histórico."
          : reason === "sensor-silent"
            ? "A placa está viva, mas o sensor não respondeu; este minuto fica como buraco no histórico."
            : reason === "stale-reading"
              ? "A última leitura retida está velha demais para amostrar; este minuto fica como buraco no histórico."
              : (refresh?.message ??
                "A leitura do sensor falhou; este minuto fica como buraco no histórico.");
      return {
        sampled: false,
        reason,
        message,
        samples: await countSamples(),
        checked_at: new Date().toISOString(),
      };
    },
  }),

  saveLiveConfig: defineAction({
    description:
      "Saves the esp32-clima MQTTY credential o dono pasted into the panel for backend sensor reading and the display on/off command (owner only; the password is never shown back nor sent to the browser).",
    request: z.object({
      username: z.string().trim().min(1).max(128),
      password: z.string().trim().min(1).max(256),
    }),
    response: z.object({ saved: z.boolean() }),
    async handler(ctx, args) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      await db
        .insert(schema.liveConfig)
        .values({
          id: 1,
          username: args.username,
          password: args.password,
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: schema.liveConfig.id,
          set: {
            username: args.username,
            password: args.password,
            updatedAt: new Date(),
          },
        });
      // The old reading outcome and its backoff no longer apply.
      await db.delete(schema.liveStatus).where(eq(schema.liveStatus.id, 1));
      await db.delete(schema.readerState).where(eq(schema.readerState.id, 1));
      ctx.invalidateQueries();
      return { saved: true };
    },
  }),

  deleteLiveConfig: defineAction({
    description:
      "Deletes the saved esp32-clima credential, turning live sensor reading off (owner only). The last received reading and history stay, with their received times.",
    request: z.object({}),
    response: z.object({ deleted: z.boolean() }),
    async handler(ctx) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      await db
        .delete(schema.liveConfig)
        .where(eq(schema.liveConfig.id, 1));
      await db.delete(schema.liveStatus).where(eq(schema.liveStatus.id, 1));
      await db.delete(schema.readerState).where(eq(schema.readerState.id, 1));
      ctx.invalidateQueries();
      return { deleted: true };
    },
  }),
} satisfies ActionsModule;

