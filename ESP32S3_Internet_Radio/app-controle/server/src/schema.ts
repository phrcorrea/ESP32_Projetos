import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

// One row per command sent to the radio. Status is honest about what we
// know: "pending" (queued, agent task dispatched), "sent" (the MQTTY broker
// accepted the publish), "failed" (publish error). Board confirmation now
// comes separately, through the retained state topic (board_state below).
export const radioCommands = sqliteTable("radio_commands", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  command: text("command").notNull(),
  label: text("label").notNull(),
  source: text("source", { enum: ["app", "amora"] }).notNull(),
  status: text("status", { enum: ["pending", "sent", "failed"] }).notNull(),
  detail: text("detail"),
  // SHA-256 of the single-use token the publishing task must present to
  // markCommandResult; the token itself only travels in the task message.
  callbackTokenHash: text("callback_token_hash"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  resolvedAt: integer("resolved_at", { mode: "timestamp_ms" }),
});

// Singleton (id = 1): the READ-ONLY MQTTY credential Paulo pastes into the
// app. The Space backend (privileged handler) uses it to subscribe to
// esp32-radio/state and esp32-radio/availability; the password is never
// sent to the browser and never displayed. It must still never be the
// board's credential or the command credential: it only reads.
export const liveConfig = sqliteTable("live_config", {
  id: integer("id").primaryKey(),
  username: text("username").notNull(),
  password: text("password").notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Singleton (id = 1): last board state actually received from the retained
// esp32-radio/state topic by the backend reader, with the availability
// seen alongside it. Lets the app, widget and Amora show the real station /
// volume / song with an honest "received at" time, instead of the last
// command sent. Payload is the validated state JSON.
export const boardState = sqliteTable("board_state", {
  id: integer("id").primaryKey(),
  payload: text("payload").notNull(),
  availability: text("availability", { enum: ["online", "offline"] }),
  receivedAt: integer("received_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Singleton (id = 1): outcome of the backend's last attempt to read the
// board state from MQTTY, so the UI can say exactly why live reading is
// or is not working (credential refused, no permission, network, board
// silent) instead of guessing. Never contains the password.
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
  // How long the backend read itself took (proxy + TLS + WS + MQTT),
  // shown in the UI so slowness is measurable instead of guessed.
  durationMs: integer("duration_ms"),
  checkedAt: integer("checked_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Singleton (id = 1): the one-reader gate for MQTT connections, shared
// by every consumer (app screen loop, getRadioStatus inline re-read,
// Amora) across processes. MQTTY refuses connections with code 3 when
// device slots fill or connects come too fast (>30/min is a reconnect
// loop per its docs), which is exactly what the old chained read loop
// did on 2026-12-29. So: one lease holder connects at a time, starts
// are paced (next_allowed_at), and failures back off exponentially
// (backoff_until) instead of hammering. Everyone else reuses the last
// stored reading.
export const readerState = sqliteTable("reader_state", {
  id: integer("id").primaryKey(),
  leaseHolder: text("lease_holder"),
  leaseExpiresAt: integer("lease_expires_at", { mode: "timestamp_ms" }),
  nextAllowedAt: integer("next_allowed_at", { mode: "timestamp_ms" }),
  backoffUntil: integer("backoff_until", { mode: "timestamp_ms" }),
  consecutiveFailures: integer("consecutive_failures").notNull().default(0),
});
