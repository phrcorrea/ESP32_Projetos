// Controle do Rádio — actions.
//
// Security model: the MQTTY HTTP token lives in the Muse vault and is only
// usable by the agent through the custom.mqtty connector helper. This Space
// never holds or sees the credential. sendCommand validates the command
// against the firmware grammar, persists it as pending, and spawns an agent
// task that publishes it through the connector and reports the broker's
// answer back via markCommandResult. Status therefore means exactly:
// pending = queued, sent = broker accepted, failed = publish error.
//
// Live board state is a separate, read-only path: Paulo pastes a
// READ-ONLY MQTTY credential into the app (saveLiveConfig, owner only)
// and the Space backend subscribes to esp32-radio/state +
// esp32-radio/availability through the privileged reader
// (server/src/privileged.ts), storing the real state with its received
// time. The browser never receives the password: the first attempt read
// from the page and the WSS handshake timed out inside the Space iframe
// on Paulo's phone (2026-12-28), so the read lives server-side now.

import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { and, asc, desc, eq, isNull, lt, lte, or } from "drizzle-orm";
import { privileged } from "@space/privileged";
import * as schema from "./schema";

export const STATIONS = [
  "Classic FM",
  "Classic FM Calm",
  "Classic FM Movies",
  "Gold UK",
  "Heart UK",
  "Heart 70s",
  "Heart 80s",
  "Heart 90s",
  "Heart 00s",
  "Heart 10s",
  "Heart Musicals",
  "Capital London",
  "Capital UK",
  "Capital Dance",
  "Capital Anthems",
  "Capital XTRA",
  "Capital Chill",
  "Radio X UK",
  "Radio X London",
  "Radio X 90s",
  "Radio X 00s",
  "Radio X Classic Rock",
  "Radio X Chilled",
  "Smooth UK",
  "Smooth 70s",
  "Smooth 80s",
  "Smooth Chill",
  "Smooth Country",
  "Smooth Relax",
  "Smooth Soul",
  "LBC UK",
  "LBC News",
  "Big Top 40",
] as const;

const COMMAND_RE =
  /^(volume=(?:100|\d{1,2})|station=(?:[1-9]|[12]\d|3[0-3])|next|prev|play=[01]|mute=[01]|favorite=[01]|rgb=(?:100|\d{1,2})|rgb_mode=[0-3]|status)$/;

function labelFor(command: string): string {
  if (command === "next") return "Próxima estação";
  if (command === "prev") return "Estação anterior";
  if (command === "status") return "Pedir status à placa";
  const [key, raw] = command.split("=");
  const value = Number(raw);
  switch (key) {
    case "volume":
      return `Volume ${value}%`;
    case "station":
      return STATIONS[value - 1] ?? `Estação ${value}`;
    case "play":
      return value === 1 ? "Tocar" : "Pausar";
    case "mute":
      return value === 1 ? "Mudo ligado" : "Mudo desligado";
    case "favorite":
      return value === 1 ? "Marcar favorita" : "Desmarcar favorita";
    case "rgb":
      return `Brilho do RGB ${value}%`;
    case "rgb_mode":
      return `Modo do RGB ${value}`;
    default:
      return command;
  }
}

type CommandRow = typeof schema.radioCommands.$inferSelect;

function serialize(row: CommandRow) {
  return {
    id: row.id,
    command: row.command,
    label: row.label,
    source: row.source,
    status: row.status,
    detail: row.detail,
    created_at: row.createdAt.toISOString(),
    resolved_at: row.resolvedAt ? row.resolvedAt.toISOString() : null,
  };
}

// The last state we *asked* the radio for, derived from commands that did
// not fail. This is intent, not a reading from the board.
function intendedState(rowsAsc: CommandRow[]) {
  const state = {
    station: null as number | null,
    volume: null as number | null,
    playing: null as boolean | null,
    muted: null as boolean | null,
    favorite: null as boolean | null,
    rgb: null as number | null,
    rgbMode: null as number | null,
  };
  for (const row of rowsAsc) {
    if (row.status === "failed") continue;
    const cmd = row.command;
    if (cmd === "next" && state.station !== null)
      state.station = state.station >= 33 ? 1 : state.station + 1;
    else if (cmd === "prev" && state.station !== null)
      state.station = state.station <= 1 ? 33 : state.station - 1;
    else if (cmd.startsWith("station=")) state.station = Number(cmd.slice(8));
    else if (cmd.startsWith("volume=")) state.volume = Number(cmd.slice(7));
    else if (cmd.startsWith("play=")) state.playing = cmd === "play=1";
    else if (cmd.startsWith("mute=")) state.muted = cmd === "mute=1";
    else if (cmd.startsWith("favorite=")) state.favorite = cmd === "favorite=1";
    else if (cmd.startsWith("rgb_mode=")) state.rgbMode = Number(cmd.slice(9));
    else if (cmd.startsWith("rgb=")) state.rgb = Number(cmd.slice(4));
  }
  return state;
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

// The board's retained state JSON (firmware 1.5.4), validated on the way
// in and on the way out so a corrupt row can never pose as real state.
const boardStateSchema = z.object({
  station: z.number().int().min(1).max(99),
  stationCount: z.number().nullable(),
  name: z.string().max(200),
  genre: z.string().max(200),
  artist: z.string().max(300),
  title: z.string().max(300),
  volume: z.number().int().min(0).max(100),
  playing: z.boolean(),
  muted: z.boolean(),
  favorite: z.boolean(),
  favoritesOnly: z.boolean(),
  radioConnected: z.boolean(),
  bufferPercent: z.number().nullable(),
  rgbMode: z.number().int().min(0).max(9),
  rgbIntensity: z.number().int().min(0).max(100),
  ip: z.string().max(64).nullable(),
  heap: z.number().nullable(),
});

// Normalize the firmware's state JSON into the stored shape; anything
// that does not parse into a plausible reading is rejected, never shown.
function parseBoardPayload(
  payload: string,
): z.infer<typeof boardStateSchema> | null {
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
  const str = (v: unknown): string => (typeof v === "string" ? v : "");
  const bool = (v: unknown): boolean => v === true;
  const station = num(r.station);
  const volume = num(r.volume);
  if (station === null || volume === null) return null;
  const candidate = {
    station: Math.round(station),
    stationCount: num(r.stationCount),
    name: str(r.name).slice(0, 200),
    genre: str(r.genre).slice(0, 200),
    artist: str(r.artist).slice(0, 300),
    title: str(r.title).slice(0, 300),
    volume: Math.round(volume),
    playing: bool(r.playing),
    muted: bool(r.muted),
    favorite: bool(r.favorite),
    favoritesOnly: bool(r.favoritesOnly),
    radioConnected: bool(r.radioConnected),
    bufferPercent: num(r.bufferPercent),
    rgbMode: Math.round(num(r.rgbMode) ?? 0),
    rgbIntensity: Math.round(num(r.rgbIntensity) ?? 0),
    ip: typeof r.ip === "string" ? r.ip.slice(0, 64) : null,
    heap: num(r.heap),
  };
  const parsed = boardStateSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

function requireOwner(ctx: Ctx) {
  if (!ctx.viewer?.isOwner) {
    throw new Error("Só o dono do rádio pode fazer isso.");
  }
}

async function loadStatus(ctx: Ctx) {
  const db = ctx.db<typeof schema>();
  const recent = await db
    .select()
    .from(schema.radioCommands)
    .orderBy(desc(schema.radioCommands.id))
    .limit(30);
  const all = await db
    .select()
    .from(schema.radioCommands)
    .orderBy(asc(schema.radioCommands.id));
  const [config] = await db
    .select()
    .from(schema.liveConfig)
    .where(eq(schema.liveConfig.id, 1));
  const [saved] = await db
    .select()
    .from(schema.boardState)
    .where(eq(schema.boardState.id, 1));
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
  let board: z.infer<typeof boardStateSchema> | null = null;
  if (saved) {
    try {
      const parsed = boardStateSchema.safeParse(JSON.parse(saved.payload));
      if (parsed.success) board = parsed.data;
    } catch {
      board = null;
    }
  }
  return {
    stations: STATIONS.map((name, i) => ({ number: i + 1, name })),
    intended: intendedState(all),
    commands: recent.map(serialize),
    pendingCount: recent.filter((r) => r.status === "pending").length,
    live: {
      configured: Boolean(config),
      isOwner: Boolean(ctx.viewer?.isOwner),
      // Username only for the owner; the password never leaves the backend.
      username: ctx.viewer?.isOwner ? (config?.username ?? null) : null,
      readingStatus: reading?.status ?? null,
      readingMessage: reading?.message ?? null,
      readingCheckedAt: reading ? reading.checkedAt.toISOString() : null,
      readingDurationMs: reading?.durationMs ?? null,
      // When the next MQTT connection is allowed (pacing or backoff),
      // so the screen can count down honestly instead of spinning.
      nextRetryAt:
        nextRetryMs > Date.now() ? new Date(nextRetryMs).toISOString() : null,
    },
    board: board
      ? {
          // Local IP / heap are owner-only diagnostics.
          state: ctx.viewer?.isOwner
            ? board
            : { ...board, ip: null, heap: null },
          availability: saved?.availability ?? null,
          received_at: saved ? saved.receivedAt.toISOString() : null,
        }
      : null,
  };
}

const statusResponse = z.object({
  stations: z.array(z.object({ number: z.number(), name: z.string() })),
  intended: z.object({
    station: z.number().nullable(),
    volume: z.number().nullable(),
    playing: z.boolean().nullable(),
    muted: z.boolean().nullable(),
    favorite: z.boolean().nullable(),
    rgb: z.number().nullable(),
    rgbMode: z.number().nullable(),
  }),
  commands: z.array(
    z.object({
      id: z.number(),
      command: z.string(),
      label: z.string(),
      source: z.enum(["app", "amora"]),
      status: z.enum(["pending", "sent", "failed"]),
      detail: z.string().nullable(),
      created_at: z.string(),
      resolved_at: z.string().nullable(),
    }),
  ),
  pendingCount: z.number(),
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
  board: z
    .object({
      state: boardStateSchema,
      availability: z.enum(["online", "offline"]).nullable(),
      received_at: z.string().nullable(),
    })
    .nullable(),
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
  // How long the caller should wait before asking again. The screen
  // loop schedules from this, so pacing/backoff live in exactly one
  // place: here.
  next_retry_ms: number;
};

// ---- The one-reader gate ----
//
// Every consumer (the screen's read loop, getRadioStatus's inline
// re-read, Amora) funnels through performRefresh, and the gate is a
// DB lease, not a process variable, because action invocations do not
// reliably share a process. Whoever holds the lease opens the single
// MQTT connection; everyone else reuses the last stored reading.
//
// Pacing: connection starts are at least PACE_MS apart (15/min).
// MQTTY's docs put the reconnect-loop timeout at >30 connections/min
// for 5 minutes and refuse with code 3 when device slots fill or
// connects come too fast — the old loop chained a new connection
// ~250ms after each ~0.9s read (~50/min, each with a random client ID
// = a new "device") and hit exactly that on 2026-12-29: one good
// read, then code 3 refusals and a frozen state. With a fixed client
// ID (privileged.ts) and 4s pacing, a read lands every ~4s and the
// state on screen is at most ~4-5s old, sustainably.
const PACE_MS = 4000;
// Longer than the privileged read's own 10s overall timeout, so a
// crashed holder never blocks readers for long.
const LEASE_MS = 15000;

function backoffMsFor(
  status: RefreshResult["status"],
  consecutiveFailures: number,
): number {
  const step = Math.max(0, consecutiveFailures - 1);
  switch (status) {
    case "broker-busy":
      // The broker asked for room: 5s, 10s, 20s, 40s, then 60s.
      return Math.min(60000, 5000 * 2 ** step);
    case "auth-error":
    case "no-permission":
      // Only Paulo fixing the credential helps, and MQTTY locks out
      // after 20 failed logins in 10 minutes: 30s doubling to 2min.
      return Math.min(120000, 30000 * 2 ** step);
    case "network-error":
    case "timeout":
      return Math.min(30000, 5000 * 2 ** step);
    default:
      // ok / no-state: the connection itself worked; pacing is enough.
      return 0;
  }
}

// Same-process fast path: concurrent callers await the same read
// instead of polling the lease.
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
        "Falta a credencial somente leitura na seção Estado ao vivo da placa.",
      checked_at: null,
      duration_ms: null,
      next_retry_ms: PACE_MS,
    };
  }
  await db
    .insert(schema.readerState)
    .values({ id: 1 })
    .onConflictDoNothing();

  // Try to become the one reader. `force` (manual retry, right after
  // saving a credential) skips pacing only — never the lease and
  // never a backoff, or the retry button becomes a hammer.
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
      // Pace from connection start, success or failure alike.
      nextAllowedAt: new Date(startedAt + PACE_MS),
    })
    .where(and(...conditions))
    .returning({ id: schema.readerState.id });

  if (acquired.length === 0) {
    // Someone else is reading, or pacing/backoff says wait. Reuse the
    // last stored reading; if a read is in flight in another process,
    // give it a brief chance to land so this caller sees fresh state
    // instead of connecting a second time.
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
  let message = "A leitura do estado da placa falhou antes de responder.";
  let durationMs: number | null = null;
  const checkedAt = new Date();
  try {
    const result = await ctx.executePrivileged(privileged.readBoardState, {
      username: config.username,
      password: config.password,
    });
    durationMs = Date.now() - startedAt;
    status = result.outcome;
    message = result.message;
    const board = result.statePayload
      ? parseBoardPayload(result.statePayload)
      : null;
    if (result.statePayload && !board) {
      status = "no-state";
      message =
        "A placa publicou um estado que o aplicativo não conseguiu interpretar. Se repetir, me avise.";
    }
    if (board) {
      const payload = JSON.stringify(board);
      await db
        .insert(schema.boardState)
        .values({
          id: 1,
          payload,
          availability: result.availability,
          receivedAt: checkedAt,
        })
        .onConflictDoUpdate({
          target: schema.boardState.id,
          set: {
            payload,
            availability: result.availability,
            receivedAt: checkedAt,
          },
        });
    } else if (result.availability !== null) {
      // Availability arrived without state: keep the last real state
      // but update online/offline honestly.
      await db
        .update(schema.boardState)
        .set({ availability: result.availability })
        .where(eq(schema.boardState.id, 1));
    }
  } catch (error) {
    durationMs = Date.now() - startedAt;
    status = "network-error";
    message = `A leitura do estado da placa falhou: ${
      error instanceof Error ? error.message : String(error)
    }`;
  }

  // Record the outcome and release the lease with its backoff.
  // status here is always a real reading outcome (the synthetic
  // not-configured/throttled statuses return earlier).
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

// A stale-state refresh may be triggered by any getRadioStatus
// caller, deliberately: Amora's action calls do not arrive with an
// owner/agent viewer identity the backend can verify (measured in the
// sandbox on 2026-12-28: isOwner=false and no local delegate, so an
// owner-only gate left her reading a frozen radio). This grants no
// new information — the board state is already returned to every
// caller — and the cost is bounded by the staleness threshold plus
// the in-flight guard: at most one short read-only MQTT subscription
// per few seconds, whoever asks. The credential itself never leaves
// the backend, and commands remain owner/agent-only.

export const Actions = {
  getRadioStatus: defineAction({
    description:
      "Returns the 33 stations, recent commands with delivery status, whether live board reading is configured, and the last real board state received from the retained MQTT state topic (station, song, volume, playing, online/offline) with the time it was received. When the stored state is stale, it first re-reads the board live so the answer is never frozen just because the app screen is closed.",
    request: z.object({}),
    response: statusResponse,
    privileged: [privileged.readBoardState],
    async handler(ctx): Promise<z.infer<typeof statusResponse>> {
      // The app screen drives continuous reads while open, but when it
      // is closed, covered or timer-throttled nothing refreshed the
      // stored state and Amora read a frozen radio for ~50s (measured
      // with Paulo on 2026-12-28). A stale stored reading therefore
      // triggers one fresh backend read inline, whoever is asking;
      // the in-flight guard and throttle keep this cheap when the
      // screen's loop is already keeping state fresh.
      {
        const db = ctx.db<typeof schema>();
        const [config] = await db
          .select()
          .from(schema.liveConfig)
          .where(eq(schema.liveConfig.id, 1));
        const [reading] = await db
          .select()
          .from(schema.liveStatus)
          .where(eq(schema.liveStatus.id, 1));
        // Stale = older than one pacing interval. performRefresh's
        // gate decides whether a connection may actually open now
        // (lease/pacing/backoff), so asking is always safe.
        const stale =
          !reading || Date.now() - reading.checkedAt.getTime() > PACE_MS;
        if (config && stale) {
          try {
            await performRefresh(ctx, false);
          } catch {
            // A failed refresh must not break the status answer; the
            // stored state and reading outcome still say what is known.
          }
        }
      }
      return loadStatus(ctx);
    },
  }),

  sendCommand: defineAction({
    description:
      "Sends one command to Paulo's ESP32 internet radio via MQTT (volume=0..100, station=1..33, next, prev, play=0/1, mute=0/1, favorite=0/1, rgb=0..100, rgb_mode=0..3, status). Returns the queued command; delivery status updates in getRadioStatus.",
    request: z.object({
      command: z
        .string()
        .regex(COMMAND_RE, "Comando fora do formato que o rádio aceita."),
    }),
    response: z.object({
      id: z.number(),
      command: z.string(),
      label: z.string(),
      status: z.enum(["pending", "sent", "failed"]),
    }),
    async handler(ctx, args) {
      // Only the owner, or his own agent (Amora) acting for him with a
      // verified local delegate identity, may drive the physical radio.
      // Viewerless callers are refused: a signed-out guest has no verified
      // identity either, so absence of a viewer proves nothing.
      const viewer = ctx.viewer;
      const isOwnerAgent =
        viewer?.source === "local" && viewer.delegate === "agent";
      if (!viewer?.isOwner && !isOwnerAgent) {
        throw new Error("Só o dono do rádio pode enviar comandos.");
      }
      const db = ctx.db<typeof schema>();
      const source = isOwnerAgent ? "amora" : "app";
      const callbackToken = crypto.randomUUID();
      const [row] = await db
        .insert(schema.radioCommands)
        .values({
          command: args.command,
          label: labelFor(args.command),
          source,
          status: "pending",
          callbackTokenHash: await sha256Hex(callbackToken),
        })
        .returning();
      if (!row) throw new Error("Não consegui registrar o comando.");

      const task = await ctx.agent.spawnTask(
        [
          `Publique exatamente um comando no rádio ESP32 do Paulo e reporte o resultado.`,
          ``,
          `Comando (id ${row.id} no Espaço controle-do-radio): ${args.command}`,
          ``,
          `Passos:`,
          `1. Rode: python3 ~/workspace/custom-connectors/custom.mqtty/bin/publish.py esp32-radio/cmd '${args.command}'`,
          `2. Se a saída for {"ok": true, ...}, chame a ação markCommandResult do Espaço controle-do-radio com {"commandId": ${row.id}, "ok": true, "callbackToken": "${callbackToken}"}.`,
          `3. Se falhar, chame markCommandResult com {"commandId": ${row.id}, "ok": false, "detail": "<resumo curto do erro>", "callbackToken": "${callbackToken}"}.`,
          ``,
          `Regras: publique uma única vez, nunca repita o comando (next/prev mudam de estação a cada entrega), não publique nenhum outro comando e não altere nada além de chamar markCommandResult.`,
        ].join("\n"),
        { expectsAction: "markCommandResult", dedupeKey: `radio-cmd-${row.id}` },
      );

      if (!task.ok) {
        await db
          .update(schema.radioCommands)
          .set({ status: "failed", detail: task.error, resolvedAt: new Date() })
          .where(eq(schema.radioCommands.id, row.id));
        ctx.invalidateQueries();
        return { id: row.id, command: row.command, label: row.label, status: "failed" as const };
      }

      ctx.invalidateQueries();
      return { id: row.id, command: row.command, label: row.label, status: "pending" as const };
    },
  }),

  markCommandResult: defineAction({
    description:
      "Records the MQTT broker's answer for a queued radio command (internal callback for the publishing task).",
    request: z.object({
      commandId: z.number().int().positive(),
      ok: z.boolean(),
      detail: z.string().max(300).optional(),
      callbackToken: z.string().min(1),
    }),
    response: z.object({ recorded: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [row] = await db
        .select()
        .from(schema.radioCommands)
        .where(eq(schema.radioCommands.id, args.commandId));
      // Only the publishing task holding this command's single-use token
      // can resolve it, and only while still pending; repeats are ignored.
      if (!row || row.status !== "pending") return { recorded: false };
      if (
        !row.callbackTokenHash ||
        row.callbackTokenHash !== (await sha256Hex(args.callbackToken))
      ) {
        return { recorded: false };
      }
      await db
        .update(schema.radioCommands)
        .set({
          status: args.ok ? "sent" : "failed",
          detail: args.detail ?? null,
          callbackTokenHash: null,
          resolvedAt: new Date(),
        })
        .where(eq(schema.radioCommands.id, args.commandId));
      ctx.invalidateQueries();
      return { recorded: true };
    },
  }),

  refreshBoardState: defineAction({
    description:
      "Reads the radio board's real retained state (station, song, volume, playing, online/offline) from MQTTY in the Space backend using the saved read-only credential, stores it with its received time and how long the read took, and reports exactly why if the read fails. Owner only.",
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
    privileged: [privileged.readBoardState],
    async handler(ctx, args): Promise<RefreshResult> {
      requireOwner(ctx);
      return performRefresh(ctx, args.force === true);
    },
  }),

  saveLiveConfig: defineAction({
    description:
      "Saves the read-only MQTTY credential Paulo pasted into the app for backend board-state reading (owner only; the password is never shown back nor sent to the browser).",
    request: z.object({
      username: z.string().trim().min(1).max(128),
      // Trimmed: copy-paste from the MQTTY panel often drags whitespace
      // along, and a generated password never starts/ends with it.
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
      // The old reading outcome no longer applies to the new credential,
      // and neither does its backoff: a fresh credential tries at once.
      await db.delete(schema.liveStatus).where(eq(schema.liveStatus.id, 1));
      await db.delete(schema.readerState).where(eq(schema.readerState.id, 1));
      ctx.invalidateQueries();
      return { saved: true };
    },
  }),

  deleteLiveConfig: defineAction({
    description:
      "Deletes the saved read-only MQTTY credential, turning live board-state reading off (owner only).",
    request: z.object({}),
    response: z.object({ deleted: z.boolean() }),
    async handler(ctx) {
      requireOwner(ctx);
      const db = ctx.db<typeof schema>();
      await db
        .delete(schema.liveConfig)
        .where(eq(schema.liveConfig.id, 1));
      await db.delete(schema.liveStatus).where(eq(schema.liveStatus.id, 1));
      await db.delete(schema.boardState).where(eq(schema.boardState.id, 1));
      await db.delete(schema.readerState).where(eq(schema.readerState.id, 1));
      ctx.invalidateQueries();
      return { deleted: true };
    },
  }),
} satisfies ActionsModule;
