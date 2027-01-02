// Painel do Clima ESP32 — actions.
//
// Mostly read-only by Paulo's decision (2026-12-29): the MQTTY HTTP
// token stays with the radio, so this Space subscribes, in the backend,
// to the retained esp32-clima/state + esp32-clima/availability topics
// using the esp32-clima credential Paulo pastes into the panel
// (saveLiveConfig, owner only). The one exception, at his request on
// 2026-12-30 ("desliga o display" by voice, and the same control in the
// panel): setDisplay publishes display=on/off to esp32-clima/cmd with
// that same credential over MQTT — no HTTP token involved — and
// confirms through the display_on the board republishes. Second
// exception, at his request on 2027-01-01 ("eu gostaria que você mesmo
// armazenasse compilasse, gerasse o bin e fizesse o OTA todo
// automático"): updateFirmware publishes ota=<url-https>|<sha256> to
// the same topic so Amora can trigger the board's automatic OTA after
// compiling and hosting the .bin; the board itself downloads it,
// verifies the SHA-256 and reboots, and confirmation is the
// ota="downloading" it republishes (firmware v1.3.2+). Third
// exception, at his request on 2027-01-01 ("eu quero ver essa função
// entrando via OTA, a outra função LDR" — the board came back on
// v1.5.0 publishing the LDR fields): calibrateLight publishes
// light=cal_dark / light=cal_light / light=cal_reset so the ambient
// light calibration (kept in the board's NVS) can be done from the
// panel or by voice, confirmed through the light_pct /
// light_calibrated the board republishes. Fourth exception, at his
// request on 2027-01-01 (automatic night mode when the LDR sees
// darkness, with buttons in the display card): setNightMode publishes
// night=auto / night=on / night=off, confirmed through the night_mode
// / night_active the board republishes (firmware v1.6.0). Fifth
// exception, at his request on 2027-01-01 (MPU-6050 motion sensor
// for the initial test, I2C 0x68, INT GPIO5): calibratemotion
// publishes motion=calibrate, confirmed ONLY by
// motion_baseline_count increasing (motion_calibrate_fail_count
// increasing = attempt refused/expired) — never by a mere
// republish, which is true even after a failed attempt. No
// other command is published. The password stays server-side and is never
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
  gt,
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
  // OTA + honest-health fields (firmware v1.3.2+/v1.4.0, parsed at
  // Paulo's request on 2027-01-01 alongside updateFirmware). `ota` is
  // idle/downloading/error, with ota_progress (0-100) while
  // downloading and ota_error after a failure or rejection; `health`
  // is healthy only with a fresh reading (ota/stale/time_unsynced/
  // degraded otherwise) and reading_age_s is the measurement's real
  // age. secrets_source (v1.4.0) says where the board's credentials
  // live — nvs (a generic, secretless .bin is safe to OTA),
  // secrets_h (compiled in) or none — never the values themselves.
  // All default to null: older firmware simply does not publish them.
  ota: z.enum(["idle", "downloading", "error"]).nullable().default(null),
  otaProgress: z.number().int().min(0).max(100).nullable().default(null),
  otaError: z.string().max(64).nullable().default(null),
  otaHeapMin: z.number().int().min(0).nullable().default(null),
  health: z
    .enum(["healthy", "ota", "stale", "time_unsynced", "degraded"])
    .nullable()
    .default(null),
  readingAgeS: z.number().int().min(0).nullable().default(null),
  secretsSource: z
    .enum(["nvs", "secrets_h", "none"])
    .nullable()
    .default(null),
  // Ambient light from the LDR on GPIO4 (firmware v1.5.0+):
  // light_raw is the ADC average (0-4095), light_pct the 0-100
  // percentage and light_calibrated whether the two-point
  // calibration (dark = 0%, full light = 100%, kept in the board's
  // NVS) is valid. While light_calibrated is false, light_pct is
  // only the raw fraction of the ADC scale — never present it as
  // calibrated light. All default to null: firmware before v1.5.0
  // does not publish them, and light_calibrated null is how
  // calibrateLight knows the command would be ignored.
  lightRaw: z.number().int().min(0).max(4095).nullable().default(null),
  lightPct: z.number().min(0).max(100).nullable().default(null),
  lightCalibrated: z.boolean().nullable().default(null),
  // Automatic night mode (firmware v1.6.0+, Paulo 2027-01-01):
  // night_mode is the mode persisted in the board's NVS — auto
  // (enters on its own when the calibrated light_pct stays below 5%
  // for 30s, leaves above 10% for 10s; never enters uncalibrated),
  // on (forced) or off (never) — and night_active whether night mode
  // is in effect right now (OLED at minimum brightness, publish LED
  // silenced). Both default to null: firmware before v1.6.0 does not
  // publish them, and night_mode null is how setNightMode knows the
  // command would be ignored. Owner-only in the status.
  nightMode: z.enum(["auto", "on", "off"]).nullable().default(null),
  nightActive: z.boolean().nullable().default(null),
  // MPU-6050 motion sensor (firmware v1.8.0+, Paulo 2027-01-01):
  // mpu_ok is sensor presence on I2C 0x68; accel_*_g and gyro_*_dps
  // are the live axes, tilt_deg the inclination from the calibrated
  // baseline, motion_state the current state and motion_event the
  // last event (with its epoch and the counters since boot).
  // motion_baseline_ok says the still/tilt baseline is calibrated.
  // All default to null: firmware before v1.8.0 does not publish
  // them, and mpu_ok null is how calibratemotion knows the command
  // would be ignored. Owner-or-agent only in the status.
  mpuOk: z.boolean().nullable().default(null),
  accelXG: z.number().min(-16).max(16).nullable().default(null),
  accelYG: z.number().min(-16).max(16).nullable().default(null),
  accelZG: z.number().min(-16).max(16).nullable().default(null),
  gyroXDps: z.number().min(-2000).max(2000).nullable().default(null),
  gyroYDps: z.number().min(-2000).max(2000).nullable().default(null),
  gyroZDps: z.number().min(-2000).max(2000).nullable().default(null),
  tiltDeg: z.number().min(0).max(180).nullable().default(null),
  motionState: z
    .enum(["still", "moved", "tilted", "fall", "absent"])
    .nullable()
    .default(null),
  motionEvent: z
    .enum(["none", "moved", "tilted", "fall", "double_tap"])
    .nullable()
    .default(null),
  motionEventEpoch: z.number().int().min(0).nullable().default(null),
  motionEventsTotal: z.number().int().min(0).nullable().default(null),
  movedCount: z.number().int().min(0).nullable().default(null),
  fallCount: z.number().int().min(0).nullable().default(null),
  doubleTapCount: z.number().int().min(0).nullable().default(null),
  motionBaselineOk: z.boolean().nullable().default(null),
  // Calibration counters: motion_baseline_count moves only when a
  // baseline is applied, motion_calibrate_fail_count only when an
  // attempt is refused/expires. They are the confirmation signal
  // for calibratemotion; null on firmware that does not publish
  // them, and null never confirms a recalibration.
  motionBaselineCount: z.number().int().min(0).nullable().default(null),
  motionCalibrateFailCount: z
    .number()
    .int()
    .min(0)
    .nullable()
    .default(null),
  // Internal die temperature of the MPU-6050 chip itself
  // (mpu_temp_c, Paulo 2027-01-01) — never ambient temperature.
  // Null on firmware that does not publish it and while the sensor
  // is absent; never an invented value.
  mpuTempC: z.number().min(-40).max(85).nullable().default(null),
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
  // Diagnostic counters are clamped instead of rejecting the whole
  // reading if a future firmware reports outside today's ranges.
  const clampedInt = (v: unknown, min: number, max: number): number | null => {
    const n = int(v);
    return n === null ? null : Math.min(max, Math.max(min, n));
  };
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
    // Unknown enum values from a future firmware become null instead
    // of rejecting the whole reading.
    ota:
      r.ota === "idle" || r.ota === "downloading" || r.ota === "error"
        ? r.ota
        : null,
    otaProgress: clampedInt(r.ota_progress, 0, 100),
    otaError: str(r.ota_error, 64),
    otaHeapMin: clampedInt(r.ota_heap_min, 0, Number.MAX_SAFE_INTEGER),
    health:
      r.health === "healthy" ||
      r.health === "ota" ||
      r.health === "stale" ||
      r.health === "time_unsynced" ||
      r.health === "degraded"
        ? r.health
        : null,
    readingAgeS: clampedInt(r.reading_age_s, 0, Number.MAX_SAFE_INTEGER),
    secretsSource:
      r.secrets_source === "nvs" ||
      r.secrets_source === "secrets_h" ||
      r.secrets_source === "none"
        ? r.secrets_source
        : null,
    // LDR fields are clamped instead of rejecting the whole reading;
    // the LDR is independent of the BME280, so they parse even when
    // sensor_ok is false.
    lightRaw: clampedInt(r.light_raw, 0, 4095),
    lightPct: (() => {
      const n = num(r.light_pct);
      return n === null ? null : Math.min(100, Math.max(0, n));
    })(),
    lightCalibrated:
      typeof r.light_calibrated === "boolean" ? r.light_calibrated : null,
    // Unknown enum values from a future firmware become null instead
    // of rejecting the whole reading.
    nightMode:
      r.night_mode === "auto" || r.night_mode === "on" || r.night_mode === "off"
        ? r.night_mode
        : null,
    nightActive:
      typeof r.night_active === "boolean" ? r.night_active : null,
    // MPU-6050 fields (v1.8.0+) are clamped instead of rejecting the
    // whole reading, and unknown enum values become null. When the
    // sensor is absent (mpu_ok=false) the axes/tilt are not real
    // measurements, so they are nulled here even if the firmware
    // publishes zeros — absent never poses as a still 0.00. The
    // counters, last event and baseline flag stay as published.
    mpuOk: typeof r.mpu_ok === "boolean" ? r.mpu_ok : null,
    accelXG:
      r.mpu_ok === false
        ? null
        : (() => {
            const n = num(r.accel_x_g);
            return n === null ? null : Math.min(16, Math.max(-16, n));
          })(),
    accelYG:
      r.mpu_ok === false
        ? null
        : (() => {
            const n = num(r.accel_y_g);
            return n === null ? null : Math.min(16, Math.max(-16, n));
          })(),
    accelZG:
      r.mpu_ok === false
        ? null
        : (() => {
            const n = num(r.accel_z_g);
            return n === null ? null : Math.min(16, Math.max(-16, n));
          })(),
    gyroXDps:
      r.mpu_ok === false
        ? null
        : (() => {
            const n = num(r.gyro_x_dps);
            return n === null ? null : Math.min(2000, Math.max(-2000, n));
          })(),
    gyroYDps:
      r.mpu_ok === false
        ? null
        : (() => {
            const n = num(r.gyro_y_dps);
            return n === null ? null : Math.min(2000, Math.max(-2000, n));
          })(),
    gyroZDps:
      r.mpu_ok === false
        ? null
        : (() => {
            const n = num(r.gyro_z_dps);
            return n === null ? null : Math.min(2000, Math.max(-2000, n));
          })(),
    tiltDeg:
      r.mpu_ok === false
        ? null
        : (() => {
            const n = num(r.tilt_deg);
            return n === null ? null : Math.min(180, Math.max(0, n));
          })(),
    motionState:
      r.motion_state === "still" ||
      r.motion_state === "moved" ||
      r.motion_state === "tilted" ||
      r.motion_state === "fall" ||
      r.motion_state === "absent"
        ? r.motion_state
        : null,
    motionEvent:
      r.motion_event === "none" ||
      r.motion_event === "moved" ||
      r.motion_event === "tilted" ||
      r.motion_event === "fall" ||
      r.motion_event === "double_tap"
        ? r.motion_event
        : null,
    motionEventEpoch: clampedInt(
      r.motion_event_epoch,
      0,
      Number.MAX_SAFE_INTEGER,
    ),
    motionEventsTotal: clampedInt(
      r.motion_events_total,
      0,
      Number.MAX_SAFE_INTEGER,
    ),
    movedCount: clampedInt(r.moved_count, 0, Number.MAX_SAFE_INTEGER),
    fallCount: clampedInt(r.fall_count, 0, Number.MAX_SAFE_INTEGER),
    doubleTapCount: clampedInt(
      r.double_tap_count,
      0,
      Number.MAX_SAFE_INTEGER,
    ),
    motionBaselineOk:
      typeof r.motion_baseline_ok === "boolean"
        ? r.motion_baseline_ok
        : null,
    motionBaselineCount: clampedInt(
      r.motion_baseline_count,
      0,
      Number.MAX_SAFE_INTEGER,
    ),
    motionCalibrateFailCount: clampedInt(
      r.motion_calibrate_fail_count,
      0,
      Number.MAX_SAFE_INTEGER,
    ),
    mpuTempC:
      r.mpu_ok === false
        ? null
        : (() => {
            const n = num(r.mpu_temp_c);
            return n === null ? null : Math.min(85, Math.max(-40, n));
          })(),
  };
  const parsed = readingSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

function requireOwner(ctx: Ctx) {
  if (!ctx.viewer?.isOwner) {
    throw new Error("Só o dono do painel pode fazer isso.");
  }
}

// Driving the physical board (the display command and the firmware
// OTA trigger) is for Paulo in the panel or Amora acting for him with
// a verified local delegate identity — the same gate as Controle do
// Rádio's sendCommand. Viewerless callers are refused: a signed-out
// guest has no verified identity either, so absence of a viewer proves
// nothing. This matters most for updateFirmware: whoever can call it
// can point the board at a .bin of their choosing (the SHA-256 proves
// integrity, not authorship), so it never opens to guests or other
// collaborators.
function isOwnerOrAgent(ctx: Ctx): boolean {
  const viewer = ctx.viewer;
  const isOwnerAgent =
    viewer?.source === "local" && viewer.delegate === "agent";
  return Boolean(viewer?.isOwner) || isOwnerAgent;
}

function requireOwnerOrAgent(
  ctx: Ctx,
  message = "Só o dono do painel pode comandar a placa.",
) {
  if (!isOwnerOrAgent(ctx)) {
    throw new Error(message);
  }
}

// History design (Paulo, 2026-12-30): sample the retained state once per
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
  // Firmware v1.3.2+ reports the measurement's real age precisely so
  // the panel never records a frozen reading as current (health
  // "stale" past 60s); honor it with the same bound as the epoch.
  if (board.readingAgeS !== null && board.readingAgeS > SAMPLE_MAX_EPOCH_AGE_S) {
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
      lightPct: board.lightPct,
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
        lightSamples: board.lightPct !== null ? 1 : 0,
        lightSum: board.lightPct,
        lightMin: board.lightPct,
        lightMax: board.lightPct,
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
          // No light in this sample (pre-v1.5.0 firmware): the hour's
          // light aggregates stay untouched, null if never recorded.
          ...(board.lightPct !== null
            ? {
                lightSamples: sql`${agg.lightSamples} + 1`,
                lightSum: sql`coalesce(${agg.lightSum}, 0) + ${board.lightPct}`,
                lightMin: sql`min(coalesce(${agg.lightMin}, ${board.lightPct}), ${board.lightPct})`,
                lightMax: sql`max(coalesce(${agg.lightMax}, ${board.lightPct}), ${board.lightPct})`,
              }
            : {}),
        },
      });
  }
  await pruneHistory(ctx, now);
  return inserted.length > 0;
}

// Freshness (audit P1-1, 2027-01-01): sensor_state.received_at is the
// instant of the MEASUREMENT, not of the last refresh. Re-reading the
// retained state must never renew it — a board hung without firing the
// Last Will would otherwise show frozen values as fresh. A reading is
// stale past 60s (same bound the firmware uses for health="stale").
const STALE_AFTER_S = 60;

function measuredAtMs(
  board: Reading,
  checkedAtMs: number,
  prev: { reading: Reading; receivedAtMs: number } | null,
): number {
  // Board clock (NTP epoch) is the measurement instant when it is
  // plausible: a real epoch, at most 120s ahead of our clock.
  if (
    board.epoch !== null &&
    board.epoch > 1_000_000_000 &&
    board.epoch * 1000 <= checkedAtMs + SAMPLE_MAX_EPOCH_AGE_S * 1000
  ) {
    return Math.min(board.epoch * 1000, checkedAtMs);
  }
  // Same publish as the one already stored (sequence + epoch equal, no
  // uptime drop that would mean a reboot): keep the stored instant, so
  // a retained old reading ages instead of renewing.
  if (
    prev &&
    board.sequence !== null &&
    board.epoch !== null &&
    prev.reading.sequence === board.sequence &&
    prev.reading.epoch === board.epoch &&
    !(
      board.uptimeS !== null &&
      prev.reading.uptimeS !== null &&
      board.uptimeS < prev.reading.uptimeS
    )
  ) {
    return prev.receivedAtMs;
  }
  // No usable epoch: the firmware's own measurement age.
  if (board.readingAgeS !== null) {
    return checkedAtMs - board.readingAgeS * 1000;
  }
  return checkedAtMs;
}

// The single path that stores a board reading (refresh and command
// confirmation alike): payload and availability always update, but the
// stored instant only advances with a genuinely new measurement.
// History sampling keeps its own freshness traps in recordSampleIfDue.
async function storeBoardState(
  ctx: Ctx,
  board: Reading,
  availability: "online" | "offline" | null,
  checkedAt: Date,
) {
  const db = ctx.db<typeof schema>();
  const [saved] = await db
    .select()
    .from(schema.sensorState)
    .where(eq(schema.sensorState.id, 1));
  let prev: { reading: Reading; receivedAtMs: number } | null = null;
  if (saved) {
    try {
      const parsed = readingSchema.safeParse(JSON.parse(saved.payload));
      if (parsed.success) {
        prev = { reading: parsed.data, receivedAtMs: saved.receivedAt.getTime() };
      }
    } catch {
      prev = null;
    }
  }
  const receivedAt = new Date(
    measuredAtMs(board, checkedAt.getTime(), prev),
  );
  const payload = JSON.stringify(board);
  await db
    .insert(schema.sensorState)
    .values({ id: 1, payload, availability, receivedAt })
    .onConflictDoUpdate({
      target: schema.sensorState.id,
      set: { payload, availability, receivedAt },
    });
  // History: at most one sampled row per clock minute (unique
  // sample_minute), 30-day rolling prune inside. Offline boards and
  // stale retained readings leave an honest gap.
  await recordSampleIfDue(ctx, board, availability, checkedAt);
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
  // Access (audit P1-7, 2027-01-01): history, its summary and the
  // board diagnostics are for the owner and his own agent only. Anyone
  // else who can call the status still sees the current reading and
  // its freshness (measured_at/reading_age_s/stale — freshness is not
  // a diagnostic), but no history, no diagnostics, no username and no
  // reader message. Do not share this Space: the current reading
  // remains visible to whoever receives the status.
  const ownerOrAgent = isOwnerOrAgent(ctx);
  const historyDesc = ownerOrAgent
    ? await db
        .select()
        .from(schema.readings)
        .orderBy(desc(schema.readings.id))
        .limit(HISTORY_RETURNED)
    : [];
  const [buffer] = ownerOrAgent
    ? await db
        .select({
          samples: sql<number>`count(*)`,
          // Only rows sampled by the 1-per-minute design (legacy rows
          // from before it have sample_minute NULL and are not counted).
          minuteSamples: sql<number>`count(case when ${schema.readings.sampleMinute} is not null then 1 end)`,
          minuteOldestMs: sql<number | null>`min(case when ${schema.readings.sampleMinute} is not null then ${schema.readings.receivedAt} end)`,
          oldestMs: sql<number | null>`min(${schema.readings.receivedAt})`,
          newestMs: sql<number | null>`max(${schema.readings.receivedAt})`,
        })
        .from(schema.readings)
    : [undefined];
  const [hourlyBuffer] = ownerOrAgent
    ? await db
        .select({
          hours: sql<number>`count(*)`,
          oldestMs: sql<number | null>`min(${schema.hourlyAggregates.hourStart})`,
        })
        .from(schema.hourlyAggregates)
    : [undefined];
  // Freshness of the stored reading, computed before diagnostics are
  // nulled for non-owners: received_at is the measurement instant
  // (see measuredAtMs), so its age now is the reading's real age. The
  // firmware's readingAgeS is a lower bound that also covers rows
  // stored before received_at became the measurement instant.
  const measuredAtMsValue = board && saved ? saved.receivedAt.getTime() : null;
  const readingAgeS =
    measuredAtMsValue === null
      ? null
      : Math.max(
          Math.max(0, Math.round((Date.now() - measuredAtMsValue) / 1000)),
          board?.readingAgeS ?? 0,
        );
  const stale =
    readingAgeS !== null &&
    (board?.health === "stale" || readingAgeS > STALE_AFTER_S);
  const isOwner = Boolean(ctx.viewer?.isOwner);
  return {
    live: {
      configured: Boolean(config),
      isOwner,
      // Username only for the owner; the password never leaves the backend.
      username: isOwner ? (config?.username ?? null) : null,
      readingStatus: reading?.status ?? null,
      readingMessage: ownerOrAgent ? (reading?.message ?? null) : null,
      readingCheckedAt: reading ? reading.checkedAt.toISOString() : null,
      readingDurationMs: reading?.durationMs ?? null,
      nextRetryAt:
        nextRetryMs > Date.now() ? new Date(nextRetryMs).toISOString() : null,
    },
    sensor: board
      ? {
          // Board-health diagnostics (RSSI, uptime, heap, chip
          // temperature, reset reason, counters, channel/IP, firmware,
          // OTA/health/night mode) are owner-or-agent only.
          reading: ownerOrAgent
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
                ota: null,
                otaProgress: null,
                otaError: null,
                otaHeapMin: null,
                health: null,
                readingAgeS: null,
                secretsSource: null,
                nightMode: null,
                nightActive: null,
                mpuOk: null,
                accelXG: null,
                accelYG: null,
                accelZG: null,
                gyroXDps: null,
                gyroYDps: null,
                gyroZDps: null,
                tiltDeg: null,
                motionState: null,
                motionEvent: null,
                motionEventEpoch: null,
                motionEventsTotal: null,
                movedCount: null,
                fallCount: null,
                doubleTapCount: null,
                motionBaselineOk: null,
                motionBaselineCount: null,
                motionCalibrateFailCount: null,
                mpuTempC: null,
              },
          availability: saved?.availability ?? null,
          // received_at is the measurement instant (measured_at, same
          // value); reading_age_s/stale say how old it really is now.
          received_at:
            measuredAtMsValue !== null
              ? new Date(measuredAtMsValue).toISOString()
              : null,
          measured_at:
            measuredAtMsValue !== null
              ? new Date(measuredAtMsValue).toISOString()
              : null,
          reading_age_s: readingAgeS,
          stale,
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
        lightPct: row.lightPct,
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
      measured_at: z.string().nullable(),
      reading_age_s: z.number().nullable(),
      stale: z.boolean(),
    })
    .nullable(),
  history: z.array(
    z.object({
      received_at: z.string(),
      epoch: z.number().nullable(),
      temperatureC: z.number(),
      humidityPct: z.number(),
      pressureHpa: z.number(),
      lightPct: z.number().nullable(),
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
      // Only Paulo fixing the credential helps, and MQTTY locks out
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
      await storeBoardState(ctx, board, result.availability, checkedAt);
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

// ---- Board commands: display (2026-12-30), OTA, light calibration
// and night mode (2027-01-01) ----
//
// Both publish to esp32-clima/cmd through the same one-connection gate
// as the reader (same fixed client ID — a second simultaneous
// connection would take over the first), never retained: a retained
// display=off would re-apply on every reconnect, and a retained
// ota=... would re-trigger an update on every reconnect. A tap or a
// voice request should not wait out the read pacing, so pacing is
// skipped, but the lease and any backoff are honored, and the command
// connection itself re-arms the pacing so the next read does not
// connect right on its heels. All commands share one serialized
// chain: display, OTA, light calibration and night mode never
// interleave, and a second OTA cannot slip in while the first is
// still being confirmed.

type CommandOutcome =
  | "ok"
  | "sent-unconfirmed"
  | "board-offline"
  | "auth-error"
  | "no-permission"
  | "network-error"
  | "timeout"
  | "broker-busy"
  // OTA only: the board answered ota="error" (cooldown, already
  // running, ...), already had a download in progress before we
  // published, or its firmware does not publish the ota field at all
  // (pre-v1.3.2: no OTA command support, update via USB first).
  | "rejected"
  | "already-downloading"
  | "unsupported-firmware"
  // Motion only: firmware v1.8.0 is running but the MPU-6050 does
  // not answer (mpu_ok=false), so there is nothing to recalibrate;
  // or the board refused/expired the calibration attempt
  // (motion_calibrate_fail_count increased — station moving).
  | "sensor-absent"
  | "calibration-refused"
  | "completed";

type PrivilegedCommandResult = {
  outcome: CommandOutcome;
  message: string;
  statePayload: string | null;
  availability: "online" | "offline" | null;
  // OTA only: firmware in the retained state before publishing.
  firmwareBefore?: string | null;
};

type GatedCommandResult = {
  outcome: CommandOutcome | "not-configured" | "throttled";
  message: string;
  board: Reading | null;
  availability: "online" | "offline" | null;
  firmwareBefore: string | null;
  checkedAt: Date;
};

let boardCommandChain: Promise<unknown> = Promise.resolve();

function performBoardCommand(
  ctx: Ctx,
  spec: {
    // What the command is, for the not-configured/throttled messages
    // ("comandar o display", "disparar a atualização do firmware").
    purpose: string;
    // Extra lease beyond LEASE_MS, sized to the confirmation wait so
    // no reader connects with the same client ID mid-command.
    leaseExtraMs: number;
    invoke: (config: {
      username: string;
      password: string;
    }) => Promise<PrivilegedCommandResult>;
  },
): Promise<GatedCommandResult> {
  const run = boardCommandChain.then(() =>
    performBoardCommandGated(ctx, spec),
  );
  boardCommandChain = run.catch(() => undefined);
  return run;
}

async function performBoardCommandGated(
  ctx: Ctx,
  spec: Parameters<typeof performBoardCommand>[1],
): Promise<GatedCommandResult> {
  const db = ctx.db<typeof schema>();
  const checkedAt = new Date();
  const [config] = await db
    .select()
    .from(schema.liveConfig)
    .where(eq(schema.liveConfig.id, 1));
  if (!config) {
    return {
      outcome: "not-configured",
      message: `Falta colar o usuário e a senha da credencial esp32-clima na configuração do painel para ${spec.purpose}.`,
      board: null,
      availability: null,
      firmwareBefore: null,
      checkedAt,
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
        leaseExpiresAt: new Date(startedAt + LEASE_MS + spec.leaseExtraMs),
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
        outcome: "throttled",
        message: `Esperando o intervalo de segurança do MQTTY (cerca de ${waitS} s) antes de ${spec.purpose}. Peça de novo em seguida.`,
        board: null,
        availability: null,
        firmwareBefore: null,
        checkedAt: new Date(),
      };
    }
    if (Date.now() >= deadline) {
      return {
        outcome: "throttled",
        message: `O painel está no meio de uma leitura do sensor e o comando para ${spec.purpose} não entrou. Peça de novo.`,
        board: null,
        availability: null,
        firmwareBefore: null,
        checkedAt: new Date(),
      };
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }

  let outcome: CommandOutcome = "network-error";
  let message = `O comando para ${spec.purpose} falhou antes de responder.`;
  let board: Reading | null = null;
  let availability: "online" | "offline" | null = null;
  let firmwareBefore: string | null = null;
  let durationMs: number | null = null;
  try {
    const result = await spec.invoke({
      username: config.username,
      password: config.password,
    });
    durationMs = Date.now() - startedAt;
    outcome = result.outcome;
    message = result.message;
    availability = result.availability;
    firmwareBefore = result.firmwareBefore ?? null;
    board = result.statePayload
      ? parseReadingPayload(result.statePayload)
      : null;
    if (board) {
      await storeBoardState(ctx, board, result.availability, checkedAt);
    } else if (result.availability !== null) {
      await db
        .update(schema.sensorState)
        .set({ availability: result.availability })
        .where(eq(schema.sensorState.id, 1));
    }
  } catch (error) {
    durationMs = Date.now() - startedAt;
    outcome = "network-error";
    message = `O comando para ${spec.purpose} falhou: ${
      error instanceof Error ? error.message : String(error)
    }`;
  }

  // Broker reachable and credential accepted (even if the board is
  // offline, rejected the command, or did not confirm) clears the
  // failure streak; real connection/credential failures back off like
  // a failed read.
  const reachable =
    outcome === "ok" ||
    outcome === "completed" ||
    outcome === "sent-unconfirmed" ||
    outcome === "board-offline" ||
    outcome === "rejected" ||
    outcome === "already-downloading" ||
    outcome === "sensor-absent" ||
    outcome === "unsupported-firmware";
  const [reader] = await db
    .select()
    .from(schema.readerState)
    .where(eq(schema.readerState.id, 1));
  const failures = reachable ? 0 : (reader?.consecutiveFailures ?? 0) + 1;
  const backoffMs = reachable
    ? 0
    : backoffMsFor(outcome as RefreshResult["status"], failures);
  const backoffUntil =
    backoffMs > 0 ? new Date(Date.now() + backoffMs) : null;
  const liveStatusValue = (
    reachable ? "ok" : outcome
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
  return { outcome, message, board, availability, firmwareBefore, checkedAt };
}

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

async function performDisplayCommand(
  ctx: Ctx,
  on: boolean,
): Promise<DisplayCommandResult> {
  const result = await performBoardCommand(ctx, {
    purpose: "comandar o display",
    leaseExtraMs: 10000,
    invoke: (config) =>
      ctx.executePrivileged(privileged.sendDisplayCommand, {
        username: config.username,
        password: config.password,
        on,
      }),
  });
  const status = result.outcome as DisplayCommandResult["status"];
  return {
    ok: status === "ok" || status === "sent-unconfirmed",
    confirmed: status === "ok",
    displayOn: result.board?.displayOn ?? null,
    status,
    message: result.message,
    checked_at: result.checkedAt.toISOString(),
  };
}

// ---- The LDR light calibration (Paulo, 2027-01-01) ----
//
// The board came back from the OTA on v1.5.0 publishing light_raw /
// light_pct / light_calibrated; the calibration itself (dark = 0%,
// full light = 100%) lives in the board's NVS and is set with
// light=cal_dark / light=cal_light / light=cal_reset on
// esp32-clima/cmd, never retained. Confirmation is the republished
// state: a fresh sequence with light_calibrated=true and light_pct
// at the calibrated end (or false again after a reset). The board
// refuses a point that would leave less than its minimum span
// between dark and light, and a first point alone still reads
// light_calibrated=false — both are reported honestly as
// sent-unconfirmed with the reason, never as success.

type LightMode = "dark" | "light" | "reset";

type LightCommandResult = {
  ok: boolean;
  confirmed: boolean;
  mode: LightMode;
  lightPct: number | null;
  lightCalibrated: boolean | null;
  status:
    | "ok"
    | "sent-unconfirmed"
    | "board-offline"
    | "unsupported-firmware"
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

async function performLightCommand(
  ctx: Ctx,
  mode: LightMode,
): Promise<LightCommandResult> {
  const purpose =
    mode === "dark"
      ? "calibrar o escuro da iluminação"
      : mode === "light"
        ? "calibrar o claro da iluminação"
        : "apagar a calibração da iluminação";
  const result = await performBoardCommand(ctx, {
    purpose,
    // The privileged side waits up to ~15s: the board republishes on
    // its publish interval (10s by default) with the new percentage.
    leaseExtraMs: 20000,
    invoke: (config) =>
      ctx.executePrivileged(privileged.sendLightCommand, {
        username: config.username,
        password: config.password,
        mode,
      }),
  });
  const status = result.outcome as LightCommandResult["status"];
  return {
    ok: status === "ok" || status === "sent-unconfirmed",
    confirmed: status === "ok",
    mode,
    lightPct: result.board?.lightPct ?? null,
    lightCalibrated: result.board?.lightCalibrated ?? null,
    status,
    message: result.message,
    checked_at: result.checkedAt.toISOString(),
  };
}

// ---- The automatic night mode (Paulo, 2027-01-01) ----
//
// Firmware v1.6.0: night=auto / night=on / night=off on
// esp32-clima/cmd, never retained, persisted in the board's NVS. In
// auto the board enters night mode on its own when the calibrated
// light_pct stays below 5% for 30s and leaves above 10% for 10s
// (hysteresis; uncalibrated light never enters); on forces it now,
// off never enters. In night mode the OLED drops to minimum
// brightness and the blue publish flash is silenced. Confirmation is
// the night_mode / night_active in the state the board
// force-publishes after applying the command. A retained state
// without night_mode is firmware before v1.6.0, which does not have
// night mode: the command is not sent and that is said honestly.

type NightMode = "auto" | "on" | "off";

type NightCommandResult = {
  ok: boolean;
  confirmed: boolean;
  mode: NightMode;
  nightMode: NightMode | null;
  nightActive: boolean | null;
  status:
    | "ok"
    | "sent-unconfirmed"
    | "board-offline"
    | "unsupported-firmware"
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

async function performNightCommand(
  ctx: Ctx,
  mode: NightMode,
): Promise<NightCommandResult> {
  const modeLabel =
    mode === "auto" ? "automático" : mode === "on" ? "ligado" : "desligado";
  const result = await performBoardCommand(ctx, {
    purpose: `pôr o modo noturno em ${modeLabel}`,
    // The privileged side waits up to ~6s: the board force-publishes
    // its state right after applying the command.
    leaseExtraMs: 10000,
    invoke: (config) =>
      ctx.executePrivileged(privileged.sendNightCommand, {
        username: config.username,
        password: config.password,
        mode,
      }),
  });
  const status = result.outcome as NightCommandResult["status"];
  return {
    ok: status === "ok" || status === "sent-unconfirmed",
    confirmed: status === "ok",
    mode,
    nightMode: result.board?.nightMode ?? null,
    nightActive: result.board?.nightActive ?? null,
    status,
    message: result.message,
    checked_at: result.checkedAt.toISOString(),
  };
}

// ---- The MPU-6050 baseline recalibration (Paulo, 2027-01-01) ----
//
// Firmware v1.8.0: motion=calibrate on esp32-clima/cmd, never
// retained. The board re-records the still/tilt baseline from the
// position it is in when the command lands, so Paulo leaves the
// station still, in its normal position. Confirmation is ONLY
// motion_baseline_count increasing against the retained state
// (motion_calibrate_fail_count increasing = refused/expired, fast
// honest error); a republished state with a newer sequence and
// mpu_ok/motion_baseline_ok=true proves nothing — that is true of
// every periodic republish, including right after a failed attempt
// while moving. Firmware without the counters can never confirm.
// A retained state without mpu_ok is firmware before
// v1.8.0 (command not sent); mpu_ok=false is the sensor not
// answering on I2C 0x68 (command not sent either) — both said
// honestly instead of pretending a recalibration happened.

type MotionCommandResult = {
  ok: boolean;
  confirmed: boolean;
  mpuOk: boolean | null;
  motionBaselineOk: boolean | null;
  motionBaselineCount: number | null;
  motionCalibrateFailCount: number | null;
  status:
    | "ok"
    | "sent-unconfirmed"
    | "board-offline"
    | "unsupported-firmware"
    | "sensor-absent"
    | "calibration-refused"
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

async function performMotionCommand(
  ctx: Ctx,
): Promise<MotionCommandResult> {
  const result = await performBoardCommand(ctx, {
    purpose: "recalibrar a referência de movimento",
    // The privileged side waits up to ~15s for the calibration
    // counters to move (baseline applied or attempt refused).
    leaseExtraMs: 20000,
    invoke: (config) =>
      ctx.executePrivileged(privileged.sendMotionCommand, {
        username: config.username,
        password: config.password,
      }),
  });
  const status = result.outcome as MotionCommandResult["status"];
  return {
    ok: status === "ok" || status === "sent-unconfirmed",
    confirmed: status === "ok",
    mpuOk: result.board?.mpuOk ?? null,
    motionBaselineOk: result.board?.motionBaselineOk ?? null,
    motionBaselineCount: result.board?.motionBaselineCount ?? null,
    motionCalibrateFailCount:
      result.board?.motionCalibrateFailCount ?? null,
    status,
    message: result.message,
    checked_at: result.checkedAt.toISOString(),
  };
}

// ---- The firmware OTA trigger (Paulo, 2027-01-01) ----
//
// Amora compiles the firmware, hosts the .bin over HTTPS (e.g. a
// GitHub release) and calls updateFirmware with the exact URL and the
// .bin's SHA-256; this publishes ota=<url>|<sha256> and the board
// (firmware v1.3.2+) downloads it into the inactive OTA partition,
// only finalizing and rebooting if the hash matches. The board's own
// brakes stay in force: 5-minute deadline, 10-minute cooldown between
// attempts, local-network URLs refused, a second command during a
// download rejected. Confirmation here is the start, not the finish:
// ota="downloading" (with ota_progress) in the republished state.
// Whoever holds the MQTT credential can command an OTA — the hash
// proves integrity, not authorship — which is why the action is
// owner/agent-only and the command is never retained.

type FirmwareUpdateResult = {
  ok: boolean;
  started: boolean;
  status:
    | "started"
    | "completed"
    | "sent-unconfirmed"
    | "rejected"
    | "already-downloading"
    | "unsupported-firmware"
    | "board-offline"
    | "invalid-request"
    | "auth-error"
    | "no-permission"
    | "network-error"
    | "timeout"
    | "broker-busy"
    | "not-configured"
    | "throttled";
  message: string;
  firmwareBefore: string | null;
  expectedVersion: string | null;
  ota: "idle" | "downloading" | "error" | null;
  otaProgress: number | null;
  otaError: string | null;
  secretsSource: "nvs" | "secrets_h" | "none" | null;
  checked_at: string;
};

// Mirrors the firmware's own otaHostAllowed anti-SSRF check, so a URL
// the board would silently ignore is refused here with a reason
// instead: HTTPS only, no userinfo, no localhost/*.local, no IPv6
// literal, no private/loopback/link-local/CGNAT/reserved IPv4 literal.
// (A public name resolving to a private address is not covered, on
// either side — documented residual risk in the firmware README.)
function otaUrlProblem(url: string): string | null {
  if (url.length >= 384) {
    return "a URL passa do limite de 383 caracteres que a placa aceita";
  }
  if (/[\s"|]/.test(url)) {
    return "a URL contém espaço, aspas ou |, que a placa recusa";
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "a URL não é uma URL válida";
  }
  if (parsed.protocol !== "https:") return "a URL precisa ser HTTPS";
  if (parsed.username || parsed.password) {
    return "a URL não pode conter usuário/senha";
  }
  if (parsed.hash) return "a URL não pode conter fragmento (#...)";
  const host = parsed.hostname.toLowerCase();
  if (!host || host.length >= 128) return "a URL não tem um host válido";
  if (host.startsWith("[")) return "a placa recusa IP IPv6 literal na URL";
  if (host === "localhost" || host.endsWith(".local")) {
    return "a placa recusa URL de rede local (localhost/.local)";
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4) {
    const octets = ipv4.slice(1).map(Number);
    if (octets.some((o) => o > 255)) return "o IP da URL é inválido";
    const [a = 0, b = 0] = octets;
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254) ||
      (a === 100 && b >= 64 && b <= 127) ||
      a >= 224
    ) {
      return "a placa recusa URL com IP de rede local/privada";
    }
  }
  return null;
}

async function performFirmwareUpdate(
  ctx: Ctx,
  args: { url: string; sha256: string; expectedVersion?: string },
): Promise<FirmwareUpdateResult> {
  const expectedVersion = args.expectedVersion?.trim() || null;
  const base = {
    firmwareBefore: null,
    expectedVersion,
    ota: null,
    otaProgress: null,
    otaError: null,
    secretsSource: null,
  } as const;
  const problem = otaUrlProblem(args.url.trim());
  if (problem) {
    return {
      ...base,
      ok: false,
      started: false,
      status: "invalid-request",
      message: `Atualização não disparada: ${problem}. Corrija a URL do .bin e peça de novo.`,
      checked_at: new Date().toISOString(),
    };
  }
  const result = await performBoardCommand(ctx, {
    purpose: "disparar a atualização do firmware",
    // The privileged side waits up to ~20s for ota="downloading".
    leaseExtraMs: 30000,
    invoke: (config) =>
      ctx.executePrivileged(privileged.sendOtaCommand, {
        username: config.username,
        password: config.password,
        url: args.url.trim(),
        sha256: args.sha256.trim().toLowerCase(),
        expectedVersion,
      }),
  });
  // "sensor-absent"/"calibration-refused" are motion-only and can
  // never come back from the OTA command; map them defensively so
  // the union stays exhaustive.
  const status: FirmwareUpdateResult["status"] =
    result.outcome === "ok"
      ? "started"
      : result.outcome === "sensor-absent" ||
          result.outcome === "calibration-refused"
        ? "network-error"
        : result.outcome;
  return {
    ok: status === "started" || status === "completed",
    started: status === "started" || status === "completed",
    status,
    message: result.message,
    firmwareBefore: result.firmwareBefore ?? result.board?.firmware ?? null,
    expectedVersion,
    ota: result.board?.ota ?? null,
    otaProgress: result.board?.otaProgress ?? null,
    otaError: result.board?.otaError ?? null,
    secretsSource: result.board?.secretsSource ?? null,
    checked_at: result.checkedAt.toISOString(),
  };
}

// A stale-state refresh is triggered only for the owner or his own
// agent (audit P1-7, 2027-01-01): other getClimateStatus callers get
// the stored reading with its real age/stale flag and never make the
// backend connect. The every-minute recorder keeps the stored reading
// fresh regardless, and the status itself is not locked because the
// offline-alert cron's identity is not proven. Saving/deleting the
// credential and the manual refresh remain owner-only.

// History periods and chart resolutions. Two layers: minute samples
// retained 30 days; hourly aggregates retained 3 years. The panel UI
// offers 1h/12h/24h/7d windows that Paulo pans back through time (drag,
// buttons, keys — 2026-12-30); the longer periods stay available to
// action callers. A panned window that starts before the minute
// layer's 30-day horizon is served from the hourly layer instead
// (bucket clamped to at least 1h), so old history stays complete
// rather than half gap. Stats (min/max/average, sample count) always
// come from the raw layer rows, never from the bucketed points.
// Panel resolutions (Paulo, 2026-12-30): 1, 5 and 15 minutes and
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
      // Null where the bucket has no light sample (recorded before
      // firmware v1.5.0): an honest gap in the light series.
      lightPct: z.number().nullable(),
    }),
  ),
  stats: z.object({
    temperatureC: metricStats,
    humidityPct: metricStats,
    pressureHpa: metricStats,
    lightPct: metricStats,
  }),
  // When the period's raw minimum/maximum of each metric happened, so
  // the chart can mark them with their time (Paulo, 2026-12-30). From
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
    lightPct: z.object({
      min: z.object({ value: z.number(), at: z.string() }).nullable(),
      max: z.object({ value: z.number(), at: z.string() }).nullable(),
    }),
  }),
  // Daily min/max/average per metric (Paulo's idea, 2026-12-30), for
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
      lightPct: metricStats,
    }),
  ),
});

type DailyExtreme = z.infer<typeof historyResponse>["daily"][number];

// Calendar days are Paulo's days: America/Sao_Paulo, not UTC. Hour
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
    lightSamples: number;
    lightSum: number;
    lightMin: number | null;
    lightMax: number | null;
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
        lightSamples: row.lightSamples,
        lightSum: row.lightSum ?? 0,
        lightMin: row.lightMin,
        lightMax: row.lightMax,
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
      acc.lightSamples += row.lightSamples;
      acc.lightSum += row.lightSum ?? 0;
      if (row.lightMin !== null) {
        acc.lightMin =
          acc.lightMin === null
            ? row.lightMin
            : Math.min(acc.lightMin, row.lightMin);
      }
      if (row.lightMax !== null) {
        acc.lightMax =
          acc.lightMax === null
            ? row.lightMax
            : Math.max(acc.lightMax, row.lightMax);
      }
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
      lightPct: {
        min: acc.lightMin,
        max: acc.lightMax,
        avg: acc.lightSamples > 0 ? acc.lightSum / acc.lightSamples : null,
      },
    };
  });
}

// Paginated full-history export for backup outside the panel (Paulo,
// 2027-01-01, audit follow-up lote 1). Strict whitelist, read-only,
// owner-or-agent only: the two history layers raw as stored, plus a
// meta snapshot. Never live_config (username/password), reader_state,
// live_status, the raw sensor_state payload, the board IP, or any
// credential/token/secret. No MQTT, no privileged handler — database
// reads only.
const exportHistoryResponse = z.discriminatedUnion("layer", [
  z.object({
    layer: z.literal("meta"),
    exportedAt: z.string(),
    minuteCount: z.number(),
    hourlyCount: z.number(),
    minuteMinReceivedAtMs: z.number().nullable(),
    minuteMaxReceivedAtMs: z.number().nullable(),
    hourlyMinHourStartMs: z.number().nullable(),
    hourlyMaxHourStartMs: z.number().nullable(),
    maxId: z.number().nullable(),
    maxHourStart: z.number().nullable(),
    lightCalibrated: z.boolean().nullable(),
    retention: z.object({
      minuteDays: z.literal(30),
      hourlyYears: z.literal(3),
      sampleIntervalMinutes: z.literal(1),
    }),
    calibration: z.object({
      pointsAvailable: z.literal(false),
      note: z.string(),
    }),
  }),
  z.object({
    layer: z.literal("minute"),
    exportedAt: z.string(),
    rows: z.array(
      z.object({
        id: z.number(),
        sequence: z.number().nullable(),
        epoch: z.number().nullable(),
        temperature_c: z.number(),
        humidity_pct: z.number(),
        pressure_hpa: z.number(),
        light_pct: z.number().nullable(),
        sample_minute: z.number().nullable(),
        received_at: z.number(),
      }),
    ),
    nextCursor: z.number().nullable(),
    totalCount: z.number(),
  }),
  z.object({
    layer: z.literal("hourly"),
    exportedAt: z.string(),
    rows: z.array(
      z.object({
        hour_start: z.number(),
        samples: z.number(),
        temperature_sum: z.number(),
        temperature_min: z.number(),
        temperature_max: z.number(),
        humidity_sum: z.number(),
        humidity_min: z.number(),
        humidity_max: z.number(),
        pressure_sum: z.number(),
        pressure_min: z.number(),
        pressure_max: z.number(),
        light_samples: z.number(),
        light_sum: z.number().nullable(),
        light_min: z.number().nullable(),
        light_max: z.number().nullable(),
      }),
    ),
    nextCursor: z.number().nullable(),
    totalCount: z.number(),
  }),
]);

export const Actions = {
  getClimateStatus: defineAction({
    description:
      "Returns the last real reading from Paulo's ESP32-S3 + BME280 sensor (temperature °C, humidity %, pressure hPa, estimated altitude, online/offline, when it was measured), board health when the firmware publishes it (RSSI, uptime, heap; from firmware v0.2.0 also chip temperature °C, last reset reason, MQTT/Wi-Fi reconnect and sensor error counters, Wi-Fi channel/IP and firmware version — null while the board is on v0.1.0, and owner-or-agent only), recent history for trends and the history buffer summary (minute samples retained 30 days, hourly aggregates retained 3 years; both owner-or-agent only — other callers get an empty history and a zeroed summary), and whether live MQTT reading is configured and healthy. Freshness is explicit and visible to whoever receives the status: sensor.measured_at (and received_at, the same instant) is when the reading was measured, never renewed by re-reading the retained state; sensor.reading_age_s is its real age now and sensor.stale is true when the board reports health=stale or the measurement is over 60s old — if stale is true, say the values are the last ones received and how old they are, even if availability is online. History is sampled once per minute in the background; use getHistory for 1h/12h/24h/7d windows (pannable into the past with endAtMs; 30d/1y/3y also accepted; owner or Paulo's own agent only). For the owner or his agent, when the stored reading is over 5s old this first re-reads the sensor live before answering; other callers never trigger that refresh and get the last stored reading with its real age. Do not share this Space: the current reading remains visible to whoever can call the status. The reading's displayOn says whether the station's OLED display is on (firmware v1.2.0+; null on older firmware) — use setDisplay when Paulo asks to turn the display on or off, by voice or chat. From firmware v1.3.2+/v1.4.0 the reading also carries the OTA and honest-health fields (owner-or-agent only, null on older firmware): ota (idle/downloading/error) with otaProgress (0-100 while downloading) and otaError, health (healthy only with a fresh reading; ota while updating, stale when the measurement is over 60s old, time_unsynced, degraded), readingAgeS (the measurement's real age in seconds), and secretsSource (nvs = credentials stored on the board so a generic secretless .bin is safe to OTA; secrets_h = compiled in; none) — use updateFirmware to trigger an automatic OTA when Paulo asks for a firmware update, and poll this status to follow otaProgress and confirm the board returns on the new firmware version. From firmware v1.5.0 the reading also carries the ambient light from the LDR on GPIO4: lightPct (0-100%, one decimal), lightRaw (ADC 0-4095) and lightCalibrated — while lightCalibrated is false, lightPct is only the raw fraction of the ADC scale, so say it is uncalibrated and never present it as calibrated light; all three are null on older firmware. Use calibrateLight when Paulo asks to calibrate the light (dark/full light) or erase that calibration. From firmware v1.6.0 the reading also carries the automatic night mode (owner-or-agent only): nightMode (auto = enters on its own when the calibrated lightPct stays below 5% for 30s and leaves above 10% for 10s, never entering while the light is uncalibrated; on = forced; off = never) and nightActive (whether night mode is in effect right now — OLED at minimum brightness and the publish LED silenced); both are null on older firmware (firmware before v1.6.0 does not have night mode). Use setNightMode when Paulo asks to change the night mode. From firmware v1.8.0 the reading also carries the MPU-6050 motion sensor (owner-or-agent only, I2C 0x68, INT GPIO5): mpuOk (sensor answering), accelXG/accelYG/accelZG in g, gyroXDps/gyroYDps/gyroZDps in degrees per second, tiltDeg (inclination from the calibrated baseline), motionState (still/moved/tilted/fall/absent), motionEvent (none/moved/tilted/fall/double_tap) with motionEventEpoch, the counters motionEventsTotal/movedCount/fallCount/doubleTapCount since boot, motionBaselineOk (still/tilt baseline calibrated), motionBaselineCount (increases only when a baseline is applied) and motionCalibrateFailCount (increases only when a calibration attempt is refused/expires; both null on firmware that does not publish them) and mpuTempC (the MPU-6050 chip's internal die temperature in °C, one decimal when reporting — never present it as ambient temperature); all are null on older firmware, and the axes/tilt/mpuTempC are null while mpuOk is false (absent never reads as zeros). Use calibratemotion when Paulo asks to recalibrate the motion baseline (station still, in its normal position). Those are the only commands this Space sends. Values are stored and returned raw (full sensor resolution, so averages stay exact), but Paulo decided on 2026-12-30 that everything shown or spoken uses one decimal place only — round temperature, humidity, pressure, altitude, dew point and light percentage to one decimal when reporting them to him.",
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
      // Only the owner or his agent may trigger the live re-read; other
      // callers get the stored reading and its real age (the offline
      // alert's cron identity is not proven, so the status itself is
      // not locked — phase 2 deliberately not applied).
      if (config && stale && isOwnerOrAgent(ctx)) {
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
      "Reads the sensor board's real retained state (temperature, humidity, pressure, ambient light, display on/off, night mode, online/offline) from MQTTY in the Space backend using the saved esp32-clima credential, stores it with its measurement time (re-reading a retained old reading never makes it fresh — getClimateStatus reports its real age and stale flag), and reports exactly why if the read fails. Owner only; this read never publishes.",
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
      "Turns the OLED display (SSD1306) on Paulo's ESP32-S3 climate station on or off — use this when Paulo asks, by voice or chat, to turn the station display on or off (\"desliga o display\", \"liga a telinha\"). Publishes display=on/off to esp32-clima/cmd from the Space backend with the saved esp32-clima credential, never retained, and waits for the board to confirm through display_on in its republished state (firmware v1.2.0+). Returns ok/confirmed, the board's confirmed displayOn (null when the firmware does not report it), and a Portuguese message saying exactly what happened — relay that outcome honestly: confirmed only when confirmed=true; board-offline means the command was not sent; sent-unconfirmed usually means older firmware. Owner or Paulo's own agent only.",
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

  calibrateLight: defineAction({
    description:
      "Calibrates the ambient-light LDR on Paulo's ESP32-S3 climate station (firmware v1.5.0+) — use this when Paulo asks, by voice or chat, to calibrate the light (\"calibra o escuro\", \"calibra o claro\", \"apaga a calibração da luz\"). mode=\"dark\" records the current light as 0% (he must keep the sensor in total darkness until it confirms), mode=\"light\" records it as 100% (full light on the sensor until it confirms), mode=\"reset\" erases the calibration stored in the board's NVS. Publishes light=cal_dark / light=cal_light / light=cal_reset to esp32-clima/cmd from the Space backend with the saved esp32-clima credential, never retained, and waits for the board to republish its state. Returns ok/confirmed, the board's lightPct (one decimal when reporting) and lightCalibrated, and a Portuguese message — relay it honestly: confirmed only when confirmed=true (calibrated with the percentage at the calibrated end, or uncalibrated after a reset); sent-unconfirmed usually means only the first calibration point was recorded (the other point is still missing, so lightCalibrated stays false) or the board refused the point because dark and light are too close together (it keeps a minimum span) — tell Paulo to keep the condition and calibrate the other point, or redo it with a bigger dark/light difference; unsupported-firmware means pre-v1.5.0 and the command was not sent; board-offline means not sent. Owner or Paulo's own agent only.",
    request: z.object({ mode: z.enum(["dark", "light", "reset"]) }),
    response: z.object({
      ok: z.boolean(),
      confirmed: z.boolean(),
      mode: z.enum(["dark", "light", "reset"]),
      lightPct: z.number().nullable(),
      lightCalibrated: z.boolean().nullable(),
      status: z.enum([
        "ok",
        "sent-unconfirmed",
        "board-offline",
        "unsupported-firmware",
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
    privileged: [privileged.sendLightCommand],
    async handler(ctx, args): Promise<LightCommandResult> {
      requireOwnerOrAgent(ctx);
      return performLightCommand(ctx, args.mode);
    },
  }),

  setNightMode: defineAction({
    description:
      "Sets the automatic night mode on Paulo's ESP32-S3 climate station (firmware v1.6.0+) — use this when Paulo asks, by voice or chat, to change the night mode (\"liga o modo noturno\", \"modo noturno automático\", \"desliga o modo noturno\"). mode=\"auto\" lets the board enter night mode on its own when the calibrated ambient light (lightPct) stays below 5% for 30s and leave above 10% for 10s (it never enters while the light is uncalibrated); mode=\"on\" forces night mode now; mode=\"off\" means it never enters. In night mode the OLED drops to minimum brightness and the blue publish LED flash is silenced. The mode persists in the board's NVS across reboots and OTA. Publishes night=auto / night=on / night=off to esp32-clima/cmd from the Space backend with the saved esp32-clima credential, never retained, and waits for the board to confirm through night_mode/night_active in its republished state. Returns ok/confirmed, the board's confirmed nightMode and nightActive (whether night mode is in effect right now), and a Portuguese message — relay it honestly: confirmed only when confirmed=true; unsupported-firmware means firmware before v1.6.0, which does not have night mode, and the command was not sent; board-offline means not sent. Owner or Paulo's own agent only.",
    request: z.object({ mode: z.enum(["auto", "on", "off"]) }),
    response: z.object({
      ok: z.boolean(),
      confirmed: z.boolean(),
      mode: z.enum(["auto", "on", "off"]),
      nightMode: z.enum(["auto", "on", "off"]).nullable(),
      nightActive: z.boolean().nullable(),
      status: z.enum([
        "ok",
        "sent-unconfirmed",
        "board-offline",
        "unsupported-firmware",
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
    privileged: [privileged.sendNightCommand],
    async handler(ctx, args): Promise<NightCommandResult> {
      requireOwnerOrAgent(ctx);
      return performNightCommand(ctx, args.mode);
    },
  }),

  calibratemotion: defineAction({
    description:
      "Recalibrates the MPU-6050 motion baseline on Paulo's ESP32-S3 climate station (firmware v1.8.0+, sensor on I2C 0x68, INT GPIO5) — use this when Paulo asks, by voice or chat, to recalibrate the motion/tilt reference (\"recalibra o movimento\", \"recalibra a referência do sensor de movimento\"). He must leave the station completely still, in its normal position of use, until it confirms. Publishes motion=calibrate to esp32-clima/cmd from the Space backend with the saved esp32-clima credential, never retained, and waits for the board to republish its state. Returns ok/confirmed, the board's mpuOk and motionBaselineOk, and a Portuguese message — relay it honestly: confirmed only when confirmed=true, which requires motion_baseline_count to increase against the retained state — a mere republish (newer sequence, mpu_ok/motion_baseline_ok=true) never confirms, and firmware without the counters returns sent-unconfirmed, never success; status=calibration-refused means motion_calibrate_fail_count increased (station moving or no stillness — relay that the calibration was refused and retry standing still); unsupported-firmware means pre-v1.8.0 and the command was not sent; sensor-absent means the MPU-6050 is not answering (mpu_ok=false) and the command was not sent; board-offline means not sent. Owner or Paulo's own agent only.",
    request: z.object({}),
    response: z.object({
      ok: z.boolean(),
      confirmed: z.boolean(),
      mpuOk: z.boolean().nullable(),
      motionBaselineOk: z.boolean().nullable(),
      motionBaselineCount: z.number().int().min(0).nullable(),
      motionCalibrateFailCount: z.number().int().min(0).nullable(),
      status: z.enum([
        "ok",
        "sent-unconfirmed",
        "board-offline",
        "unsupported-firmware",
        "sensor-absent",
        "calibration-refused",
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
    privileged: [privileged.sendMotionCommand],
    async handler(ctx): Promise<MotionCommandResult> {
      requireOwnerOrAgent(ctx);
      return performMotionCommand(ctx);
    },
  }),

  updateFirmware: defineAction({
    description:
      "Triggers an automatic OTA firmware update on Paulo's ESP32-S3 climate station — use this only when Paulo has asked for that firmware update (he asked on 2027-01-01 for Amora to store, compile, generate the .bin and do the OTA fully automatically). First compile the firmware and host the resulting .bin at a public HTTPS URL (e.g. a GitHub release asset), then pass that exact url (max 383 chars, no local-network/private-IP/localhost host — the board refuses those), the .bin's SHA-256 as 64 hex chars in sha256, and expectedVersion (the new firmware version string, e.g. \"1.4.1\") when known. Publishes ota=<url>|<sha256> to esp32-clima/cmd from the Space backend with the saved esp32-clima credential, never retained; the board (firmware v1.3.2+) downloads the .bin into its inactive OTA partition and only finalizes and reboots if the SHA-256 matches, so a wrong hash or URL leaves it running the current firmware. Before calling, check getClimateStatus: a generic secretless .bin is only safe when the reading's secretsSource is \"nvs\" (credentials stored on the board, firmware v1.4.0+); if it is \"secrets_h\" or null, the .bin must carry Paulo's real secrets.h or the board loses Wi-Fi/MQTT until reflashed via USB — never OTA a dummy-secrets build in that state. Returns ok/started, status (started = board confirmed ota=\"downloading\"; completed = it already came back on expectedVersion; rejected = board refused, e.g. its 10-minute cooldown between OTA attempts, see otaError; already-downloading; unsupported-firmware = pre-v1.3.2, update via USB first; board-offline = command not sent; sent-unconfirmed = sent but no confirmation seen), firmwareBefore, the board's ota/otaProgress/otaError/secretsSource, and a Portuguese message — relay that outcome honestly. After started, poll getClimateStatus (ota/otaProgress while downloading, health \"ota\") until availability returns and firmware equals expectedVersion with ota \"idle\"; the download deadline on the board is 5 minutes. Owner or Paulo's own agent only.",
    request: z.object({
      url: z.string().trim().min(9).max(383),
      sha256: z
        .string()
        .trim()
        .regex(/^[0-9a-fA-F]{64}$/, "sha256 precisa ter 64 caracteres hexadecimais"),
      expectedVersion: z
        .string()
        .trim()
        .min(1)
        .max(32)
        .regex(/^[A-Za-z0-9][A-Za-z0-9.+-]*$/)
        .optional(),
    }),
    response: z.object({
      ok: z.boolean(),
      started: z.boolean(),
      status: z.enum([
        "started",
        "completed",
        "sent-unconfirmed",
        "rejected",
        "already-downloading",
        "unsupported-firmware",
        "board-offline",
        "invalid-request",
        "auth-error",
        "no-permission",
        "network-error",
        "timeout",
        "broker-busy",
        "not-configured",
        "throttled",
      ]),
      message: z.string(),
      firmwareBefore: z.string().nullable(),
      expectedVersion: z.string().nullable(),
      ota: z.enum(["idle", "downloading", "error"]).nullable(),
      otaProgress: z.number().nullable(),
      otaError: z.string().nullable(),
      secretsSource: z.enum(["nvs", "secrets_h", "none"]).nullable(),
      checked_at: z.string(),
    }),
    privileged: [privileged.sendOtaCommand],
    async handler(ctx, args): Promise<FirmwareUpdateResult> {
      requireOwnerOrAgent(ctx);
      return performFirmwareUpdate(ctx, args);
    },
  }),

  getHistory: defineAction({
    description:
      "Owner or Paulo's own agent only. Returns Paulo's sensor history for a window (1h, 12h, 24h, 7d, 30d, 1y or 3y; the panel UI offers 1h/12h/24h/7d) with an optional chart resolution in minutes (bucketMinutes; the panel offers 1, 5, 15 and 60 in every window; sensible default per period) and an optional endAtMs (epoch ms) to pan the window into the past — omit it for the live window ending now; the response's isCurrent says which. Two layers: minute samples retained 30 days, hourly aggregates (avg/min/max) retained 3 years; a window starting before the minute layer's horizon is served from the hourly layer with bucketMinutes clamped to at least 60. Returns chart points (bucket averages), the raw sample count in the window, raw min/max/average per metric, when each metric's raw window minimum/maximum happened (extremes), and daily min/max/average per metric (temperature °C, humidity %, pressure hPa, ambient light % from the LDR — lightPct is null in points/stats/extremes/daily recorded before firmware v1.5.0, an honest gap) by America/Sao_Paulo calendar day for every window, derived from the hourly aggregates; the current day is marked partial. Missing minutes/hours/days are real gaps (board offline or read failed) and are never interpolated. Values are raw/full-resolution; when reporting temperature, humidity, pressure or light percentage to Paulo, round to one decimal place (his decision, 2026-12-30).",
    request: z.object({
      period: z.enum(["1h", "12h", "24h", "7d", "30d", "1y", "3y"]),
      bucketMinutes: z.number().int().min(1).max(43200).optional(),
      endAtMs: z.number().int().positive().optional(),
    }),
    response: historyResponse,
    async handler(ctx, args): Promise<z.infer<typeof historyResponse>> {
      requireOwnerOrAgent(
        ctx,
        "O histórico é só do dono do painel e da Amora dele.",
      );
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
      // Buckets align to Paulo's clock (America/Sao_Paulo, UTC-3, no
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
            lightPct: sql<number | null>`avg(${schema.readings.lightPct})`,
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
            lightMin: sql<number | null>`min(${schema.readings.lightPct})`,
            lightMax: sql<number | null>`max(${schema.readings.lightPct})`,
            lightAvg: sql<number | null>`avg(${schema.readings.lightPct})`,
          })
          .from(schema.readings)
          .where(and(gte(schema.readings.receivedAt, start), lte(schema.readings.receivedAt, end)));
        const extremeOf = async (
          column:
            | typeof schema.readings.temperatureC
            | typeof schema.readings.humidityPct
            | typeof schema.readings.pressureHpa
            | typeof schema.readings.lightPct,
          order: typeof asc | typeof desc,
        ) => {
          const [row] = await db
            .select({ value: column, at: schema.readings.receivedAt })
            .from(schema.readings)
            .where(
              and(
                gte(schema.readings.receivedAt, start),
                lte(schema.readings.receivedAt, end),
                // Light is nullable (pre-v1.5.0 samples): an extreme
                // must come from a row that actually recorded it.
                isNotNull(column),
              ),
            )
            .orderBy(order(column))
            .limit(1);
          return row && row.value !== null
            ? { value: row.value, at: row.at.toISOString() }
            : null;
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
          lightPct: {
            min: await extremeOf(schema.readings.lightPct, asc),
            max: await extremeOf(schema.readings.lightPct, desc),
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
            lightPct: row.lightPct,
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
            lightPct: {
              min: stats?.lightMin ?? null,
              max: stats?.lightMax ?? null,
              avg: stats?.lightAvg ?? null,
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
          lightPct: sql<number | null>`case when coalesce(sum(${agg.lightSamples}), 0) > 0 then sum(${agg.lightSum}) / sum(${agg.lightSamples}) end`,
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
          lightMin: sql<number | null>`min(${agg.lightMin})`,
          lightMax: sql<number | null>`max(${agg.lightMax})`,
          lightAvg: sql<number | null>`case when coalesce(sum(${agg.lightSamples}), 0) > 0 then sum(${agg.lightSum}) / sum(${agg.lightSamples}) end`,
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
          | typeof agg.pressureMax
          | typeof agg.lightMin
          | typeof agg.lightMax,
        order: typeof asc | typeof desc,
      ) => {
        const [row] = await db
          .select({ value: column, at: agg.hourStart })
          .from(agg)
          .where(
            and(gte(agg.hourStart, start), lt(agg.hourStart, end), isNotNull(column)),
          )
          .orderBy(order(column))
          .limit(1);
        return row && row.value !== null
          ? { value: row.value, at: row.at.toISOString() }
          : null;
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
        lightPct: {
          min: await hourlyExtremeOf(agg.lightMin, asc),
          max: await hourlyExtremeOf(agg.lightMax, desc),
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
          lightPct: row.lightPct,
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
          lightPct: {
            min: stats?.lightMin ?? null,
            max: stats?.lightMax ?? null,
            avg: stats?.lightAvg ?? null,
          },
        },
        extremes,
        daily,
      };
    },
  }),

  exportHistoryPage: defineAction({
    description:
      "Exports Paulo's full sensor history page by page for backup outside the panel — read-only, owner or Paulo's own agent only, and never containing secrets: it returns only the two history layers exactly as stored (raw values, timestamps in epoch ms) and never the saved esp32-clima credential (username/password), reader/live status, the raw sensor state payload, the board IP, or any token. Usage: call layer=\"meta\" first for exportedAt, minuteCount/hourlyCount, each layer's time range (minuteMinReceivedAtMs/minuteMaxReceivedAtMs, hourlyMinHourStartMs/hourlyMaxHourStartMs), maxId, maxHourStart, lightCalibrated, retention (minute samples 1/min retained 30 days; hourly aggregates retained 3 years) and the calibration note (the raw cal_dark/cal_light points live only in the board's NVS, namespace clima-ldr, and are not published in its state, so they cannot be exported — only lightCalibrated says whether a calibration exists); then page layer=\"minute\" with until=maxId and layer=\"hourly\" with until=maxHourStart, starting with no cursor (or cursor=0) and passing each response's nextCursor as the next cursor until nextCursor is null — until freezes the snapshot so rows recorded during the export are excluded. limit is 1..2000 rows per page (default 1000); totalCount counts the rows up to until (the whole layer when until is omitted), so a complete backup holds exactly totalCount rows per layer. Minute rows carry id, sequence, epoch, temperature_c, humidity_pct, pressure_hpa, light_pct (null before firmware v1.5.0), sample_minute and received_at (ms); hourly rows carry hour_start (ms), samples, the temperature/humidity/pressure sum/min/max and light_samples/light_sum/light_min/light_max (light sum/min/max null for hours recorded before the LDR). This action reads only the panel database — no MQTT, no command to the board, nothing written.",
    request: z.object({
      layer: z.enum(["meta", "minute", "hourly"]),
      cursor: z.number().int().min(0).optional(),
      until: z.number().int().min(0).optional(),
      limit: z.number().int().min(1).max(2000).default(1000),
    }),
    response: exportHistoryResponse,
    async handler(ctx, args): Promise<z.infer<typeof exportHistoryResponse>> {
      requireOwnerOrAgent(ctx);
      const db = ctx.db<typeof schema>();
      const exportedAt = new Date().toISOString();

      if (args.layer === "meta") {
        const [minute] = await db
          .select({
            count: sql<number>`count(*)`,
            maxId: sql<number | null>`max(${schema.readings.id})`,
            minMs: sql<number | null>`min(${schema.readings.receivedAt})`,
            maxMs: sql<number | null>`max(${schema.readings.receivedAt})`,
          })
          .from(schema.readings);
        const [hourly] = await db
          .select({
            count: sql<number>`count(*)`,
            minMs: sql<number | null>`min(${schema.hourlyAggregates.hourStart})`,
            maxMs: sql<number | null>`max(${schema.hourlyAggregates.hourStart})`,
          })
          .from(schema.hourlyAggregates);
        // Only lightCalibrated leaves the stored state — never the
        // payload itself, diagnostics or IP.
        const [saved] = await db
          .select({ payload: schema.sensorState.payload })
          .from(schema.sensorState)
          .where(eq(schema.sensorState.id, 1));
        let lightCalibrated: boolean | null = null;
        if (saved) {
          try {
            const parsed = readingSchema.safeParse(JSON.parse(saved.payload));
            if (parsed.success) lightCalibrated = parsed.data.lightCalibrated;
          } catch {
            lightCalibrated = null;
          }
        }
        return {
          layer: "meta",
          exportedAt,
          minuteCount: minute?.count ?? 0,
          hourlyCount: hourly?.count ?? 0,
          minuteMinReceivedAtMs: minute?.minMs ?? null,
          minuteMaxReceivedAtMs: minute?.maxMs ?? null,
          hourlyMinHourStartMs: hourly?.minMs ?? null,
          hourlyMaxHourStartMs: hourly?.maxMs ?? null,
          maxId: minute?.maxId ?? null,
          maxHourStart: hourly?.maxMs ?? null,
          lightCalibrated,
          retention: {
            minuteDays: 30,
            hourlyYears: 3,
            sampleIntervalMinutes: 1,
          },
          calibration: {
            pointsAvailable: false,
            note: "pontos brutos cal_dark/cal_light vivem só na NVS da placa (namespace clima-ldr) e não são publicados no estado",
          },
        };
      }

      if (args.layer === "minute") {
        const cursor = args.cursor ?? 0;
        const conditions = [gt(schema.readings.id, cursor)];
        if (args.until !== undefined) {
          conditions.push(lte(schema.readings.id, args.until));
        }
        // One extra row tells whether another page exists, so
        // nextCursor is null exactly when the export is complete.
        const fetched = await db
          .select({
            id: schema.readings.id,
            sequence: schema.readings.sequence,
            epoch: schema.readings.epoch,
            temperature_c: schema.readings.temperatureC,
            humidity_pct: schema.readings.humidityPct,
            pressure_hpa: schema.readings.pressureHpa,
            light_pct: schema.readings.lightPct,
            sample_minute: schema.readings.sampleMinute,
            received_at: schema.readings.receivedAt,
          })
          .from(schema.readings)
          .where(and(...conditions))
          .orderBy(asc(schema.readings.id))
          .limit(args.limit + 1);
        const hasMore = fetched.length > args.limit;
        const page = hasMore ? fetched.slice(0, args.limit) : fetched;
        const [total] = await db
          .select({ count: sql<number>`count(*)` })
          .from(schema.readings)
          .where(
            args.until !== undefined
              ? lte(schema.readings.id, args.until)
              : undefined,
          );
        return {
          layer: "minute",
          exportedAt,
          rows: page.map((row) => ({
            id: row.id,
            sequence: row.sequence,
            epoch: row.epoch,
            temperature_c: row.temperature_c,
            humidity_pct: row.humidity_pct,
            pressure_hpa: row.pressure_hpa,
            light_pct: row.light_pct,
            sample_minute: row.sample_minute,
            received_at: row.received_at.getTime(),
          })),
          nextCursor: hasMore ? (page[page.length - 1]?.id ?? null) : null,
          totalCount: total?.count ?? 0,
        };
      }

      const agg = schema.hourlyAggregates;
      const cursor = args.cursor ?? 0;
      const conditions = [gt(agg.hourStart, new Date(cursor))];
      if (args.until !== undefined) {
        conditions.push(lte(agg.hourStart, new Date(args.until)));
      }
      const fetched = await db
        .select({
          hour_start: agg.hourStart,
          samples: agg.samples,
          temperature_sum: agg.temperatureSum,
          temperature_min: agg.temperatureMin,
          temperature_max: agg.temperatureMax,
          humidity_sum: agg.humiditySum,
          humidity_min: agg.humidityMin,
          humidity_max: agg.humidityMax,
          pressure_sum: agg.pressureSum,
          pressure_min: agg.pressureMin,
          pressure_max: agg.pressureMax,
          light_samples: agg.lightSamples,
          light_sum: agg.lightSum,
          light_min: agg.lightMin,
          light_max: agg.lightMax,
        })
        .from(agg)
        .where(and(...conditions))
        .orderBy(asc(agg.hourStart))
        .limit(args.limit + 1);
      const hasMore = fetched.length > args.limit;
      const page = hasMore ? fetched.slice(0, args.limit) : fetched;
      const [total] = await db
        .select({ count: sql<number>`count(*)` })
        .from(agg)
        .where(
          args.until !== undefined
            ? lte(agg.hourStart, new Date(args.until))
            : undefined,
        );
      return {
        layer: "hourly",
        exportedAt,
        rows: page.map((row) => ({
          hour_start: row.hour_start.getTime(),
          samples: row.samples,
          temperature_sum: row.temperature_sum,
          temperature_min: row.temperature_min,
          temperature_max: row.temperature_max,
          humidity_sum: row.humidity_sum,
          humidity_min: row.humidity_min,
          humidity_max: row.humidity_max,
          pressure_sum: row.pressure_sum,
          pressure_min: row.pressure_min,
          pressure_max: row.pressure_max,
          light_samples: row.light_samples,
          light_sum: row.light_sum,
          light_min: row.light_min,
          light_max: row.light_max,
        })),
        nextCursor: hasMore
          ? (page[page.length - 1]?.hour_start.getTime() ?? null)
          : null,
        totalCount: total?.count ?? 0,
      };
    },
  }),

  // The background recorder, scheduled every minute. Open by design,
  // deliberately: the scheduler runs without an owner identity, so
  // gating it would stop the history. Residual, accepted and
  // documented: whoever can call it can trigger a bounded sampling
  // attempt (one row per minute by the unique index, reader gate
  // pacing/backoff, freshness traps in recordSampleIfDue) and learns
  // only sampled/reason and the total sample count — no values, no
  // history. This recorder never publishes.
  recordHistorySample: defineAction({
    description:
      "Records one history sample (temperature, humidity, pressure and, from firmware v1.5.0, ambient light percentage) for the current minute into the rolling 30-day minute buffer and the current hour's aggregate (retained 3 years), reading the sensor's retained MQTT state in the backend with the saved esp32-clima credential. Scheduled every minute so history accumulates with the panel closed; if the board is offline, the sensor is silent, or the read fails, that minute stays an honest gap and the response says why. Also prunes minute samples older than 30 days and hourly aggregates older than 3 years.",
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
      // enough to sample honestly. receivedAt is the measurement
      // instant, so this bound is the same 120s freshness trap
      // recordSampleIfDue applies to epoch/readingAgeS.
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
        Date.now() - saved.receivedAt.getTime() <= SAMPLE_MAX_EPOCH_AGE_S * 1000 &&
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
      "Saves the esp32-clima MQTTY credential Paulo pasted into the panel for backend sensor reading, the display on/off command, the light calibration command, the night mode command and the firmware OTA trigger (owner only; the password is never shown back nor sent to the browser).",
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

