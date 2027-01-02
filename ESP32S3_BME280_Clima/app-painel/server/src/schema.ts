import {
  index,
  integer,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

// Singleton (id = 1): the esp32-clima MQTTY credential Paulo pastes into
// the panel. The Space backend (privileged handler) uses it to subscribe
// to esp32-clima/state and esp32-clima/availability and, since Paulo
// asked for display control in the panel (2026-12-30), to publish the
// single display=on/off command to esp32-clima/cmd. The password is
// never sent to the browser and never shown.
export const liveConfig = sqliteTable("live_config", {
  id: integer("id").primaryKey(),
  username: text("username").notNull(),
  password: text("password").notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Singleton (id = 1): last reading actually received from the retained
// esp32-clima/state topic by the backend reader, with the availability
// seen alongside it. Payload is the validated, normalized reading JSON
// (see readingSchema in actions.ts); sensor_ok=false readings are stored
// too, so the panel can say honestly that the board is up but the sensor
// did not answer. received_at is the instant of the MEASUREMENT, not of
// the last refresh (audit P1-1, 2027-01-01): re-reading the retained
// state updates payload/availability but never renews received_at for
// the same publish, so a hung board's frozen reading ages honestly
// (see measuredAtMs/storeBoardState in actions.ts). No migration: the
// column already existed, only its meaning was corrected.
export const sensorState = sqliteTable("sensor_state", {
  id: integer("id").primaryKey(),
  payload: text("payload").notNull(),
  availability: text("availability", { enum: ["online", "offline"] }),
  receivedAt: integer("received_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// History buffer (Paulo's design, 2026-12-30): one sampled reading per
// clock minute, kept for a rolling 30 days (~43,200 rows max), pruned on
// every sample. `sampleMinute` is floor(received_at / 60000) with a
// unique index, so the panel, the status reader and the every-minute
// background recorder can all try to record and exactly one row lands
// per minute. Rows recorded before this design (one per board publish
// while the panel was open) keep sample_minute NULL — SQLite unique
// indexes allow many NULLs — and age out with the same 30-day prune.
// Minutes with no row are real gaps (board offline, sensor silent, or
// the read failed); nothing is interpolated or invented to fill them.
export const readings = sqliteTable(
  "readings",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    sequence: integer("sequence"),
    epoch: integer("epoch"),
    temperatureC: real("temperature_c").notNull(),
    humidityPct: real("humidity_pct").notNull(),
    pressureHpa: real("pressure_hpa").notNull(),
    // Ambient light from the LDR (firmware v1.5.0+): light_pct 0-100,
    // calibrated on the board (NVS) or raw ADC fraction while
    // light_calibrated is false. Nullable: samples recorded before
    // v1.5.0 (and any minute the board did not publish it) stay an
    // honest gap in the light series, never backfilled.
    lightPct: real("light_pct"),
    sampleMinute: integer("sample_minute"),
    receivedAt: integer("received_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [
    uniqueIndex("readings_sample_minute_unique").on(table.sampleMinute),
    index("readings_received_at_idx").on(table.receivedAt),
  ],
);

// Second history layer (Paulo, 2026-12-30): hourly aggregates — average
// (kept as sum + sample count so it stays exact as minutes land), min
// and max of temperature, humidity and pressure — retained for a
// rolling 3 years (~26,300 rows max), pruned with the minute buffer.
// Updated incrementally by every minute sample that actually inserts;
// hours with no samples simply have no row (honest gaps, no invention).
export const hourlyAggregates = sqliteTable("hourly_aggregates", {
  hourStart: integer("hour_start", { mode: "timestamp_ms" }).primaryKey(),
  samples: integer("samples").notNull(),
  temperatureSum: real("temperature_sum").notNull(),
  temperatureMin: real("temperature_min").notNull(),
  temperatureMax: real("temperature_max").notNull(),
  humiditySum: real("humidity_sum").notNull(),
  humidityMin: real("humidity_min").notNull(),
  humidityMax: real("humidity_max").notNull(),
  pressureSum: real("pressure_sum").notNull(),
  pressureMin: real("pressure_min").notNull(),
  pressureMax: real("pressure_max").notNull(),
  // Light layer (firmware v1.5.0+): its own sample count, because
  // hours recorded before the LDR existed have temperature/humidity/
  // pressure but no light — sum/min/max stay null there (honest gap)
  // and the weighted average divides by light_samples, not samples.
  lightSamples: integer("light_samples").notNull().default(0),
  lightSum: real("light_sum"),
  lightMin: real("light_min"),
  lightMax: real("light_max"),
});

// Singleton (id = 1): outcome of the backend's last attempt to read the
// sensor state from MQTTY, so the UI can say exactly why live reading is
// or is not working instead of guessing. Never contains the password.
export const liveStatus = sqliteTable("live_status", {
  id: integer("id").primaryKey(),
  status: text("status", {
    enum: [
      "ok",
      "auth-error",
      "no-permission",
      "no-state",
      "network-error",
      "timeout",
      "broker-busy",
    ],
  }).notNull(),
  message: text("message").notNull(),
  durationMs: integer("duration_ms"),
  checkedAt: integer("checked_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Singleton (id = 1): the one-reader gate for MQTT connections, shared
// by every consumer across processes — same design as Controle do Rádio.
// MQTTY refuses connections with code 3 when device slots fill or
// connects come too fast, so one lease holder connects at a time, starts
// are paced, and failures back off exponentially. Everyone else reuses
// the last stored reading.
export const readerState = sqliteTable("reader_state", {
  id: integer("id").primaryKey(),
  leaseHolder: text("lease_holder"),
  leaseExpiresAt: integer("lease_expires_at", { mode: "timestamp_ms" }),
  nextAllowedAt: integer("next_allowed_at", { mode: "timestamp_ms" }),
  backoffUntil: integer("backoff_until", { mode: "timestamp_ms" }),
  consecutiveFailures: integer("consecutive_failures").notNull().default(0),
});
