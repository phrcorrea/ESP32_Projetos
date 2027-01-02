// Backend MQTT client for the sensor board: reads its retained state
// and publishes exactly five commands to esp32-clima/cmd, never
// retained — display=on/off (Paulo, 2026-12-30, by voice through
// Amora and by button in the panel), confirmed through the display_on
// the board force-publishes after applying it (firmware v1.2.0+);
// ota=<url-https>|<sha256> (Paulo, 2027-01-01: Amora compiles,
// generates the .bin and does the OTA fully automatically), confirmed
// through the ota="downloading" the board publishes when the download
// starts (firmware v1.3.2+); light=cal_dark / light=cal_light /
// light=cal_reset (Paulo, 2027-01-01, the LDR function that entered
// via OTA in v1.5.0), confirmed through the light_pct /
// light_calibrated the board republishes; and night=auto / night=on /
// night=off (Paulo, 2027-01-01: automatic night mode dimming the OLED
// and silencing the publish LED when the LDR sees darkness, firmware
// v1.6.0), confirmed through the night_mode / night_active the board
// force-publishes after applying it; and motion=calibrate (Paulo,
// 2027-01-01: MPU-6050 on I2C 0x68, INT on GPIO5, firmware v1.8.0 —
// recalibrates the still/tilt baseline), confirmed ONLY by
// motion_baseline_count increasing (it moves only when a baseline
// is applied; motion_calibrate_fail_count increasing means the
// attempt was refused/expired). No other
// command is ever published.
//
// Why here and not in the browser: the Space iframe could not complete
// the WSS subscription to broker.mqtty.com:8884 (handshake timed out on
// Paulo's phone, 2026-12-28), so the read moved to the backend. The
// esp32-clima credential stays server-side: it arrives as this contract's
// argument from the action that loaded it from live_config, and is never
// returned to the browser, logged, or included in any message.
//
// Transport, proven from this VM on 2026-12-28: direct TLS to the broker
// is intercepted (wrong-version), so the socket goes through the egress
// proxy from the environment (HTTP CONNECT, IPv4 — node:net under Bun
// hangs on the proxy's IPv6 address), then TLS with certificate
// verification, a manual WebSocket upgrade to /mqtt, and a minimal MQTT
// 3.1.1 subscribe (CONNECT/SUBSCRIBE/DISCONNECT only, never publishes).
// With an invalid credential the real broker simply hangs up before
// CONNACK, which is reported as a probable credential refusal.

import { connect as netConnect, type Socket } from "node:net";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import { randomBytes } from "node:crypto";
import {
  definePrivilegedContracts,
  definePrivilegedHandlers,
  z,
} from "@hatch/space-sdk";

const BROKER_HOST = "broker.mqtty.com";
const BROKER_PORT = 8884;
const STATE_TOPIC = "esp32-clima/state";
const AVAILABILITY_TOPIC = "esp32-clima/availability";
const CMD_TOPIC = "esp32-clima/cmd";
const OVERALL_TIMEOUT_MS = 10000;
const AFTER_SUBACK_WAIT_MS = 2500;
// Once the state itself has arrived, availability is only a bonus:
// give it a short grace, then finish instead of holding the read (and
// the app's continuous read loop) hostage. Availability is subscribed
// first so its retained value usually lands before the state and this
// grace never runs at all (measured 2026-12-28: full setup to CONNACK
// is ~0.5s, so a 700ms grace was doubling every read).
const STATE_GRACE_MS = 200;

export const privileged = definePrivilegedContracts({
  readSensorState: {
    request: z.object({
      username: z.string().min(1).max(128),
      password: z.string().min(1).max(256),
    }),
    response: z.object({
      outcome: z.enum([
        "ok",
        "auth-error",
        "no-permission",
        "no-state",
        "network-error",
        "timeout",
        "broker-busy",
      ]),
      message: z.string().max(600),
      statePayload: z.string().max(8192).nullable(),
      availability: z.enum(["online", "offline"]).nullable(),
    }),
    timeoutMs: 25000,
  },
  sendDisplayCommand: {
    request: z.object({
      username: z.string().min(1).max(128),
      password: z.string().min(1).max(256),
      on: z.boolean(),
    }),
    response: z.object({
      outcome: z.enum([
        "ok",
        "sent-unconfirmed",
        "board-offline",
        "auth-error",
        "no-permission",
        "network-error",
        "timeout",
        "broker-busy",
      ]),
      message: z.string().max(600),
      statePayload: z.string().max(8192).nullable(),
      availability: z.enum(["online", "offline"]).nullable(),
      displayOn: z.boolean().nullable(),
    }),
    timeoutMs: 30000,
  },
  sendLightCommand: {
    request: z.object({
      username: z.string().min(1).max(128),
      password: z.string().min(1).max(256),
      // dark = current light becomes 0%, light = 100%, reset erases
      // the calibration in the board's NVS (firmware v1.5.0+).
      mode: z.enum(["dark", "light", "reset"]),
    }),
    response: z.object({
      outcome: z.enum([
        "ok",
        "sent-unconfirmed",
        "board-offline",
        "unsupported-firmware",
        "auth-error",
        "no-permission",
        "network-error",
        "timeout",
        "broker-busy",
      ]),
      message: z.string().max(600),
      statePayload: z.string().max(8192).nullable(),
      availability: z.enum(["online", "offline"]).nullable(),
      lightPct: z.number().nullable(),
      lightCalibrated: z.boolean().nullable(),
    }),
    // Retained wait + publish + up to 15s waiting for the board to
    // republish on its publish interval (10s by default) with the
    // percentage already computed from the new calibration.
    timeoutMs: 35000,
  },
  sendNightCommand: {
    request: z.object({
      username: z.string().min(1).max(128),
      password: z.string().min(1).max(256),
      // auto = enters night mode on its own when the calibrated LDR
      // light stays dark, on = forced now, off = never (firmware
      // v1.6.0+, persisted in the board's NVS).
      mode: z.enum(["auto", "on", "off"]),
    }),
    response: z.object({
      outcome: z.enum([
        "ok",
        "sent-unconfirmed",
        "board-offline",
        "unsupported-firmware",
        "auth-error",
        "no-permission",
        "network-error",
        "timeout",
        "broker-busy",
      ]),
      message: z.string().max(600),
      statePayload: z.string().max(8192).nullable(),
      availability: z.enum(["online", "offline"]).nullable(),
      nightMode: z.enum(["auto", "on", "off"]).nullable(),
      nightActive: z.boolean().nullable(),
    }),
    // Retained wait + publish + up to 6s waiting for the state the
    // board force-publishes right after applying the command.
    timeoutMs: 30000,
  },
  sendMotionCommand: {
    request: z.object({
      username: z.string().min(1).max(128),
      password: z.string().min(1).max(256),
    }),
    response: z.object({
      outcome: z.enum([
        "ok",
        "sent-unconfirmed",
        "board-offline",
        "unsupported-firmware",
        "sensor-absent",
        // The board refused/expired this calibration attempt
        // (motion_calibrate_fail_count increased): station moving
        // or never still enough. Fast, honest failure — never "ok".
        "calibration-refused",
        "auth-error",
        "no-permission",
        "network-error",
        "timeout",
        "broker-busy",
      ]),
      message: z.string().max(600),
      statePayload: z.string().max(8192).nullable(),
      availability: z.enum(["online", "offline"]).nullable(),
      mpuOk: z.boolean().nullable(),
      motionBaselineOk: z.boolean().nullable(),
      motionBaselineCount: z.number().int().min(0).nullable(),
      motionCalibrateFailCount: z.number().int().min(0).nullable(),
    }),
    // Retained wait + publish + up to 15s waiting for the board's
    // calibration counters to move: motion_baseline_count only
    // increases when a new baseline is actually applied, and
    // motion_calibrate_fail_count only when an attempt is refused
    // or expires. A republished state alone proves nothing — a
    // newer sequence with mpu_ok/motion_baseline_ok=true is true of
    // every periodic republish, including after a failed attempt
    // while the station was moving (the verifier hole this fixes).
    timeoutMs: 35000,
  },
  sendOtaCommand: {
    request: z.object({
      username: z.string().min(1).max(128),
      password: z.string().min(1).max(256),
      // Exact .bin URL + SHA-256 Amora compiled and hosted; validated
      // again in actions.ts (HTTPS, host the board accepts) before
      // this contract is ever called.
      url: z.string().min(9).max(383),
      sha256: z.string().regex(/^[0-9a-f]{64}$/),
      expectedVersion: z.string().max(32).nullable(),
    }),
    response: z.object({
      outcome: z.enum([
        "ok",
        "completed",
        "sent-unconfirmed",
        "rejected",
        "already-downloading",
        "unsupported-firmware",
        "board-offline",
        "auth-error",
        "no-permission",
        "network-error",
        "timeout",
        "broker-busy",
      ]),
      message: z.string().max(600),
      statePayload: z.string().max(8192).nullable(),
      availability: z.enum(["online", "offline"]).nullable(),
      firmwareBefore: z.string().max(32).nullable(),
    }),
    // Retained wait + publish + up to 20s waiting for the board to
    // republish with ota="downloading" (it force-publishes when the
    // download starts, so this is normally a few seconds).
    timeoutMs: 45000,
  },
});

type ReadResult = z.infer<(typeof privileged)["readSensorState"]["response"]>;

function fail(
  outcomeValue: ReadResult["outcome"],
  message: string,
): ReadResult {
  return { outcome: outcomeValue, message, statePayload: null, availability: null };
}

// ---- MQTT packet helpers ----

function encodeString(value: string): Buffer {
  const bytes = Buffer.from(value, "utf8");
  const head = Buffer.alloc(2);
  head.writeUInt16BE(bytes.length, 0);
  return Buffer.concat([head, bytes]);
}

function mqttPacket(header: number, body: Buffer): Buffer {
  const lengthBytes: number[] = [];
  let length = body.length;
  do {
    let byte = length % 128;
    length = Math.floor(length / 128);
    if (length > 0) byte |= 0x80;
    lengthBytes.push(byte);
  } while (length > 0);
  return Buffer.concat([Buffer.from([header, ...lengthBytes]), body]);
}

function connectPacket(username: string, password: string): Buffer {
  // FIXED client ID, per MQTTY's docs ("unique per device and fixed
  // across reconnects"): a random ID per read made every read a brand
  // new "device", filling the account's device slots until the broker
  // refused connections with code 3 (measured 2026-12-29). One fixed
  // ID = one slot, reused by every read. The reader gate in actions.ts
  // guarantees only one connection uses it at a time, so there is no
  // duplicate-ID takeover either.
  const clientId = "painel-clima-backend";
  const body = Buffer.concat([
    encodeString("MQTT"),
    Buffer.from([4, 0xc2, 0, 30]), // 3.1.1, user+pass+clean, keepalive 30s
    encodeString(clientId),
    encodeString(username),
    encodeString(password),
  ]);
  return mqttPacket(0x10, body);
}

function subscribePacket(): Buffer {
  const body = Buffer.concat([
    Buffer.from([0, 1]),
    // Availability first: brokers deliver retained messages in
    // subscription order, so online/offline is known by the time the
    // state arrives and the read can finish immediately.
    encodeString(AVAILABILITY_TOPIC),
    Buffer.from([0]),
    encodeString(STATE_TOPIC),
    Buffer.from([0]),
  ]);
  return mqttPacket(0x82, body);
}

// QoS 1 publish of a board command, never retained: a retained
// display=off would re-apply on every board reconnect and fight Paulo
// turning it back on, a retained ota=... would re-trigger an update
// on every reconnect, and a retained night=... would override the
// mode persisted in the board's NVS on every reconnect.
function publishCommandPacket(payload: string): Buffer {
  const body = Buffer.concat([
    encodeString(CMD_TOPIC),
    Buffer.from([0, 2]), // packet id 2, awaited in the PUBACK
    Buffer.from(payload, "utf8"),
  ]);
  return mqttPacket(0x32, body); // PUBLISH, QoS 1, retain 0
}

function stateField(payload: string | null, field: string): unknown {
  if (!payload) return null;
  try {
    const parsed = JSON.parse(payload) as Record<string, unknown>;
    return parsed[field] ?? null;
  } catch {
    return null;
  }
}

function displayOnFromPayload(payload: string | null): boolean | null {
  const value = stateField(payload, "display_on");
  return typeof value === "boolean" ? value : null;
}

function nightModeFromPayload(
  payload: string | null,
): "auto" | "on" | "off" | null {
  const value = stateField(payload, "night_mode");
  return value === "auto" || value === "on" || value === "off"
    ? value
    : null;
}

function nightActiveFromPayload(payload: string | null): boolean | null {
  const value = stateField(payload, "night_active");
  return typeof value === "boolean" ? value : null;
}

// MPU-6050 motion fields (firmware v1.8.0+): mpu_ok says the sensor
// answered on I2C 0x68; motion_baseline_ok whether the still/tilt
// baseline is calibrated. Both null on older firmware.
function mpuOkFromPayload(payload: string | null): boolean | null {
  const value = stateField(payload, "mpu_ok");
  return typeof value === "boolean" ? value : null;
}

function motionBaselineOkFromPayload(
  payload: string | null,
): boolean | null {
  const value = stateField(payload, "motion_baseline_ok");
  return typeof value === "boolean" ? value : null;
}

// Calibration counters (firmware with the verifier fix): the board
// increments motion_baseline_count ONLY when it applies a new
// baseline, and motion_calibrate_fail_count ONLY when a calibration
// attempt is refused or expires (station moving / no stillness).
// They are the only honest confirmation signal for motion=calibrate:
// sequence, mpu_ok and motion_baseline_ok are all true on any
// periodic republish, so confirming from them declared success even
// when the calibration had just failed. Null on firmware that does
// not publish them (legacy/intermediate) and on malformed values —
// null can never confirm anything.
interface MotionCounters {
  baselineCount: number | null;
  failCount: number | null;
}

function motionCounterFromPayload(
  payload: string | null,
  field: string,
): number | null {
  const value = stateField(payload, field);
  return typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0
    ? value
    : null;
}

function motionCountersFromPayload(
  payload: string | null,
): MotionCounters {
  return {
    baselineCount: motionCounterFromPayload(
      payload,
      "motion_baseline_count",
    ),
    failCount: motionCounterFromPayload(
      payload,
      "motion_calibrate_fail_count",
    ),
  };
}

// ---- WebSocket framing (client side, masked) ----

function wsFrame(opcode: number, payload: Buffer): Buffer {
  const mask = randomBytes(4);
  const masked = Buffer.alloc(payload.length);
  for (let i = 0; i < payload.length; i++) {
    masked[i] = (payload[i] ?? 0) ^ (mask[i % 4] ?? 0);
  }
  let header: Buffer;
  if (payload.length < 126) {
    header = Buffer.from([0x80 | opcode, 0x80 | payload.length]);
  } else if (payload.length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  return Buffer.concat([header, mask, masked]);
}

interface WsFrame {
  opcode: number;
  payload: Buffer;
}

// Incremental frame parser; returns complete frames and the leftover.
function parseWsFrames(buffer: Buffer): { frames: WsFrame[]; rest: Buffer } {
  const frames: WsFrame[] = [];
  let offset = 0;
  for (;;) {
    if (buffer.length - offset < 2) break;
    const b0 = buffer[offset] ?? 0;
    const b1 = buffer[offset + 1] ?? 0;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let length = b1 & 0x7f;
    let pos = offset + 2;
    if (length === 126) {
      if (buffer.length - pos < 2) break;
      length = buffer.readUInt16BE(pos);
      pos += 2;
    } else if (length === 127) {
      if (buffer.length - pos < 8) break;
      length = Number(buffer.readBigUInt64BE(pos));
      pos += 8;
    }
    let mask: Buffer | null = null;
    if (masked) {
      if (buffer.length - pos < 4) break;
      mask = buffer.subarray(pos, pos + 4);
      pos += 4;
    }
    if (buffer.length - pos < length) break;
    const payload = Buffer.from(buffer.subarray(pos, pos + length));
    if (mask) {
      for (let i = 0; i < payload.length; i++) {
        payload[i] = (payload[i] ?? 0) ^ (mask[i % 4] ?? 0);
      }
    }
    frames.push({ opcode, payload });
    offset = pos + length;
  }
  return { frames, rest: buffer.subarray(offset) };
}

// ---- Transport: proxy CONNECT (when configured) + TLS ----

function proxyFromEnv(): URL | null {
  const raw =
    process.env.https_proxy ??
    process.env.HTTPS_PROXY ??
    process.env.all_proxy ??
    process.env.ALL_PROXY ??
    process.env.http_proxy ??
    process.env.HTTP_PROXY;
  if (!raw) return null;
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

function openTlsSocket(): Promise<TLSSocket> {
  return new Promise((resolve, reject) => {
    const proxy = proxyFromEnv();
    const target = proxy
      ? { host: proxy.hostname, port: Number(proxy.port || 3128) }
      : { host: BROKER_HOST, port: BROKER_PORT };
    // family: 4 matters: under Bun, node:net to the proxy hostname's
    // IPv6 address connects but never delivers the CONNECT response.
    const raw: Socket = netConnect({ ...target, family: 4 });
    let settled = false;
    const failOnce = (error: Error) => {
      if (settled) return;
      settled = true;
      raw.destroy();
      reject(error);
    };
    raw.once("error", failOnce);
    raw.once("connect", () => {
      const startTls = (leftover: Buffer) => {
        const secure = tlsConnect(
          { socket: raw, servername: BROKER_HOST, rejectUnauthorized: true },
          () => {
            if (settled) return;
            settled = true;
            resolve(secure);
          },
        );
        secure.once("error", failOnce);
        if (leftover.length > 0) secure.unshift(leftover);
      };
      if (!proxy) {
        startTls(Buffer.alloc(0));
        return;
      }
      let buffer = Buffer.alloc(0);
      const onData = (chunk: Buffer) => {
        buffer = Buffer.concat([buffer, chunk]);
        const end = buffer.indexOf("\r\n\r\n");
        if (end < 0) {
          if (buffer.length > 8192) {
            raw.removeListener("data", onData);
            failOnce(new Error("proxy respondeu de forma inesperada"));
          }
          return;
        }
        raw.removeListener("data", onData);
        const statusLine = buffer.subarray(0, end).toString("latin1").split("\r\n")[0] ?? "";
        if (!/^HTTP\/1\.[01] 200/.test(statusLine)) {
          failOnce(
            new Error(
              `o proxy de saída recusou o túnel para o MQTTY (${statusLine || "sem resposta"})`,
            ),
          );
          return;
        }
        startTls(buffer.subarray(end + 4));
      };
      raw.on("data", onData);
      const auth =
        proxy.username || proxy.password
          ? `Proxy-Authorization: Basic ${Buffer.from(
              `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`,
            ).toString("base64")}\r\n`
          : "";
      raw.write(
        `CONNECT ${BROKER_HOST}:${BROKER_PORT} HTTP/1.1\r\nHost: ${BROKER_HOST}:${BROKER_PORT}\r\n${auth}\r\n`,
      );
    });
  });
}

// ---- The read itself ----

async function readSensorState(args: {
  username: string;
  password: string;
}): Promise<ReadResult> {
  const username = args.username.trim();
  const password = args.password.trim();
  // Phase timings, reported in the result message: on 2026-12-28
  // reads were taking the full 18s overall timeout in production
  // while a standalone probe connected in ~0.5s, and nobody could see
  // which phase ate the time.
  const startedAt = Date.now();
  const marks: Record<string, number> = {};
  const mark = (label: string) => {
    if (marks[label] === undefined) marks[label] = Date.now() - startedAt;
  };
  const timingLabel = () =>
    Object.entries(marks)
      .map(([label, ms]) => `${label} ${(ms / 1000).toFixed(1).replace(".", ",")}s`)
      .join(", ");
  const okMessage = () =>
    `Leitura do sensor recebida do MQTTY pelo backend (${timingLabel()}).`;
  let socket: TLSSocket;
  // The connect deadline timer MUST be cleared once the socket opens:
  // left running, it kept the privileged process alive for the full
  // 18s after the result was already ready at ~0.9s, so every read
  // was delivered 18s late (measured 2026-12-28 — the real cause of
  // the "demorando para atualizar", not the polling interval).
  let connectTimer: ReturnType<typeof setTimeout> | null = null;
  try {
    socket = await Promise.race([
      openTlsSocket(),
      new Promise<never>((_, reject) => {
        connectTimer = setTimeout(
          () => reject(new Error("tempo esgotado abrindo a conexão segura")),
          OVERALL_TIMEOUT_MS,
        );
      }),
    ]);
  } catch (error) {
    if (connectTimer) clearTimeout(connectTimer);
    const detail = error instanceof Error ? error.message : String(error);
    return fail(
      detail.includes("tempo esgotado") ? "timeout" : "network-error",
      `O backend não alcançou o MQTTY: ${detail}.`,
    );
  }
  if (connectTimer) clearTimeout(connectTimer);

  mark("conexão");
  return new Promise<ReadResult>((resolve) => {
    let done = false;
    let phase: "upgrade" | "awaiting-connack" | "awaiting-suback" | "collecting" =
      "upgrade";
    let httpBuffer = Buffer.alloc(0);
    let wsBuffer = Buffer.alloc(0);
    let fragment = Buffer.alloc(0);
    let mqttBuffer = Buffer.alloc(0);
    let statePayload: string | null = null;
    let availability: "online" | "offline" | null = null;
    let subackTimer: ReturnType<typeof setTimeout> | null = null;
    let stateGraceTimer: ReturnType<typeof setTimeout> | null = null;

    const finish = (result: ReadResult) => {
      if (done) return;
      done = true;
      clearTimeout(overallTimer);
      if (subackTimer) clearTimeout(subackTimer);
      if (stateGraceTimer) clearTimeout(stateGraceTimer);
      try {
        if (phase !== "upgrade") {
          socket.write(wsFrame(0x2, mqttPacket(0xe0, Buffer.alloc(0))));
        }
        socket.write(wsFrame(0x8, Buffer.alloc(0)));
      } catch {
        // Socket already gone.
      }
      socket.destroy();
      resolve(result);
    };

    const succeedIfComplete = () => {
      if (statePayload !== null && availability !== null) {
        finish({
          outcome: "ok",
          message: okMessage(),
          statePayload,
          availability,
        });
      }
    };

    const overallTimer = setTimeout(() => {
      if (statePayload !== null) {
        finish({
          outcome: "ok",
          message: okMessage(),
          statePayload,
          availability,
        });
        return;
      }
      const waiting =
        phase === "upgrade"
          ? "a abertura do WebSocket seguro"
          : phase === "awaiting-connack"
            ? "o MQTTY aceitar o login"
            : phase === "awaiting-suback"
              ? "o MQTTY confirmar a assinatura dos tópicos"
              : "a leitura retida do sensor";
      finish(
        fail(
          "timeout",
          `Tempo esgotado esperando ${waiting} (backend, ${Math.round(OVERALL_TIMEOUT_MS / 1000)}s).`,
        ),
      );
    }, OVERALL_TIMEOUT_MS);

    const handlePublish = (flags: number, body: Buffer) => {
      if (body.length < 2) return;
      const topicLength = body.readUInt16BE(0);
      const topic = body.subarray(2, 2 + topicLength).toString("utf8");
      let offset = 2 + topicLength;
      const qos = (flags >> 1) & 0x03;
      if (qos > 0) offset += 2;
      const payload = body.subarray(offset).toString("utf8");
      if (topic === STATE_TOPIC) {
        statePayload = payload;
        mark("estado");
      } else if (topic === AVAILABILITY_TOPIC) {
        mark("presença");
        const value = payload.trim().toLowerCase();
        if (value === "online" || value === "offline") availability = value;
      }
      succeedIfComplete();
      if (
        !done &&
        statePayload !== null &&
        availability === null &&
        stateGraceTimer === null
      ) {
        stateGraceTimer = setTimeout(() => {
          finish({
            outcome: "ok",
            message: okMessage(),
            statePayload,
            availability,
          });
        }, STATE_GRACE_MS);
      }
    };

    const drainMqtt = () => {
      for (;;) {
        if (mqttBuffer.length < 2) return;
        let multiplier = 1;
        let remaining = 0;
        let pos = 1;
        let complete = false;
        while (pos < mqttBuffer.length && pos <= 4) {
          const byte = mqttBuffer[pos] ?? 0;
          remaining += (byte & 0x7f) * multiplier;
          pos += 1;
          if ((byte & 0x80) === 0) {
            complete = true;
            break;
          }
          multiplier *= 128;
        }
        if (!complete || mqttBuffer.length < pos + remaining) return;
        const header = mqttBuffer[0] ?? 0;
        const body = mqttBuffer.subarray(pos, pos + remaining);
        mqttBuffer = mqttBuffer.subarray(pos + remaining);
        const type = header & 0xf0;
        if (type === 0x20) {
          const rc = body[1] ?? 0;
          if (rc === 0) {
            phase = "awaiting-suback";
            mark("login");
            socket.write(wsFrame(0x2, subscribePacket()));
          } else if (rc === 4) {
            finish(
              fail(
                "auth-error",
                "O MQTTY recusou o login: usuário ou senha não conferem. Confira se é o usuário da credencial esp32-clima que o painel do MQTTY mostra (não é o nome da credencial) e cole a senha de novo.",
              ),
            );
            return;
          } else if (rc === 3) {
            // Server unavailable: MQTTY's docs name the causes — all
            // device slots in use, or too many connects a minute. The
            // reader gate backs off exponentially on this instead of
            // retrying into the refusal.
            finish(
              fail(
                "broker-busy",
                "O MQTTY recusou a conexão de leitura (código 3: servidor indisponível — slots de aparelho cheios ou conexões demais por minuto). O aplicativo vai esperar um pouco e tentar de novo sozinho, sem martelar o broker; o último estado recebido continua na tela.",
              ),
            );
            return;
          } else if (rc === 5) {
            finish(
              fail(
                "no-permission",
                "O MQTTY recusou o login por falta de permissão. Confira se a credencial colada é a esp32-clima, limitada ao prefixo esp32-clima, no painel do MQTTY.",
              ),
            );
            return;
          } else {
            finish(
              fail(
                "network-error",
                `O MQTTY recusou a conexão (código ${rc} do protocolo MQTT).`,
              ),
            );
            return;
          }
        } else if (type === 0x90) {
          const granted = [...body.subarray(2)];
          if (granted.length === 0 || granted.some((g) => g === 0x80)) {
            finish(
              fail(
                "no-permission",
                `O login passou, mas o MQTTY negou a leitura dos tópicos ${STATE_TOPIC} e ${AVAILABILITY_TOPIC}. Confira se a credencial colada é a esp32-clima, com acesso ao prefixo esp32-clima.`,
              ),
            );
            return;
          }
          phase = "collecting";
          mark("assinatura");
          // Retained messages should already be on their way; give them
          // a short window, then report honestly what arrived.
          subackTimer = setTimeout(() => {
            if (statePayload !== null) {
              finish({
                outcome: "ok",
                message: okMessage(),
                statePayload,
                availability,
              });
            } else {
              finish({
                outcome: "no-state",
                message:
                  availability !== null
                    ? `Conectado ao MQTTY e a placa consta ${availability === "online" ? "online" : "offline"}, mas nenhuma leitura chegou ainda. A placa pode ainda não ter publicado a primeira leitura.`
                    : `Conectado ao MQTTY, mas nada chegou dos tópicos ${STATE_TOPIC} e ${AVAILABILITY_TOPIC}. A placa pode estar desligada ou ainda não ter publicado a primeira leitura, ou a credencial colada não é a esp32-clima.`,
                statePayload: null,
                availability,
              });
            }
          }, AFTER_SUBACK_WAIT_MS);
        } else if (type === 0x30) {
          handlePublish(header & 0x0f, Buffer.from(body));
          if (done) return;
        }
      }
    };

    socket.on("data", (chunk: Buffer) => {
      if (done) return;
      if (phase === "upgrade") {
        httpBuffer = Buffer.concat([httpBuffer, chunk]);
        const end = httpBuffer.indexOf("\r\n\r\n");
        if (end < 0) {
          if (httpBuffer.length > 16384) {
            finish(fail("network-error", "O MQTTY respondeu de forma inesperada à abertura do WebSocket."));
          }
          return;
        }
        const head = httpBuffer.subarray(0, end).toString("latin1");
        if (!/^HTTP\/1\.[01] 101/.test(head)) {
          finish(
            fail(
              "network-error",
              `O MQTTY não aceitou o WebSocket seguro (${head.split("\r\n")[0] || "sem resposta"}).`,
            ),
          );
          return;
        }
        phase = "awaiting-connack";
        mark("websocket");
        const rest = httpBuffer.subarray(end + 4);
        httpBuffer = Buffer.alloc(0);
        socket.write(wsFrame(0x2, connectPacket(username, password)));
        if (rest.length > 0) {
          // Fall through with the leftover bytes as WS frames.
          chunk = Buffer.from(rest);
        } else {
          return;
        }
      }
      wsBuffer = Buffer.concat([wsBuffer, chunk]);
      const { frames, rest } = parseWsFrames(wsBuffer);
      wsBuffer = Buffer.from(rest);
      for (const frame of frames) {
        if (frame.opcode === 0x9) {
          socket.write(wsFrame(0xa, frame.payload)); // ping -> pong
        } else if (frame.opcode === 0x8) {
          finish(
            phase === "awaiting-connack"
              ? fail(
                  "auth-error",
                  "O MQTTY fechou a conexão antes de aceitar o login. Isso quase sempre é a credencial: confira se o usuário é o da credencial esp32-clima que o painel mostra (não é o nome da credencial) e se a senha foi colada inteira.",
                )
              : fail(
                  "network-error",
                  "O MQTTY fechou a conexão de leitura antes de entregar a leitura do sensor.",
                ),
          );
          return;
        } else if (frame.opcode === 0x2 || frame.opcode === 0x0) {
          fragment = Buffer.concat([fragment, frame.payload]);
          // Server frames from MQTTY are not fragmented in practice;
          // treat each binary frame as complete MQTT bytes and let the
          // MQTT parser reassemble across frames.
          mqttBuffer = Buffer.concat([mqttBuffer, fragment]);
          fragment = Buffer.alloc(0);
          drainMqtt();
          if (done) return;
        }
      }
    });

    socket.on("error", (error: Error) => {
      finish(
        fail(
          "network-error",
          `A conexão de leitura com o MQTTY falhou: ${error.message}.`,
        ),
      );
    });
    socket.on("close", () => {
      if (done) return;
      finish(
        phase === "awaiting-connack"
          ? fail(
              "auth-error",
              "O MQTTY fechou a conexão antes de aceitar o login. Isso quase sempre é a credencial: confira se o usuário é o da credencial esp32-clima que o painel mostra (não é o nome da credencial) e se a senha foi colada inteira.",
            )
          : statePayload !== null
            ? {
                outcome: "ok",
                message: okMessage(),
                statePayload,
                availability,
              }
            : fail(
                "network-error",
                "A conexão de leitura com o MQTTY caiu antes de entregar a leitura do sensor.",
              ),
      );
    });

    const key = randomBytes(16).toString("base64");
    socket.write(
      `GET /mqtt HTTP/1.1\r\nHost: ${BROKER_HOST}:${BROKER_PORT}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Protocol: mqtt\r\n\r\n`,
    );
  });
}

// ---- Board commands: display, light calibration, night mode, OTA ----
//
// One connection, same fixed client ID and gate as the reader:
// subscribe to state + availability, look at the retained values first
// (an offline board never receives a non-retained command, so say so
// instead of pretending), publish the command QoS 1, and wait for the
// PUBACK plus the state the board republishes after applying it —
// display_on for the display, night_mode for the night mode,
// ota="downloading" for the OTA. The
// per-command spec decides, from the retained state, whether to
// publish at all (precheck) and whether a republished state confirms,
// rejects, or completes the command (evaluate). Sent-but-unconfirmed
// is reported as exactly that — older firmware ignores the command
// and never publishes the confirming field.

type DisplayResult = z.infer<
  (typeof privileged)["sendDisplayCommand"]["response"]
>;
type OtaResult = z.infer<(typeof privileged)["sendOtaCommand"]["response"]>;
type LightResult = z.infer<
  (typeof privileged)["sendLightCommand"]["response"]
>;
type NightResult = z.infer<
  (typeof privileged)["sendNightCommand"]["response"]
>;
type MotionResult = z.infer<
  (typeof privileged)["sendMotionCommand"]["response"]
>;

type CommandVerdict = { outcome: string; message: string };

interface BoardCommandSpec<R> {
  payload: string;
  // Infinitive phrase for connection-failure messages ("ligar o
  // display", "disparar a atualização do firmware").
  purpose: string;
  confirmWaitMs: number;
  // Runs on the retained state before publishing; a verdict means
  // "do not publish, report this instead" (board offline is handled
  // by the shared code before this).
  precheck: (statePayload: string | null) => CommandVerdict | null;
  // Runs on every state republished after the publish (and once when
  // the PUBACK lands); a verdict finishes the command.
  evaluate: (statePayload: string | null) => CommandVerdict | null;
  unconfirmedMessage: (statePayload: string | null) => string;
  makeResult: (
    outcome: string,
    message: string,
    statePayload: string | null,
    availability: "online" | "offline" | null,
  ) => R;
}

const RETAINED_WAIT_MS = 900;
const DISPLAY_CONFIRM_WAIT_MS = 6000;
const NIGHT_CONFIRM_WAIT_MS = 6000;
const OTA_CONFIRM_WAIT_MS = 20000;
const PUBACK_WAIT_MS = 4000;

async function sendBoardCommand<R>(
  args: { username: string; password: string },
  spec: BoardCommandSpec<R>,
): Promise<R> {
  const username = args.username.trim();
  const password = args.password.trim();
  let connectTimer: ReturnType<typeof setTimeout> | null = null;
  let socket: TLSSocket;
  try {
    socket = await Promise.race([
      openTlsSocket(),
      new Promise<never>((_, reject) => {
        connectTimer = setTimeout(
          () => reject(new Error("tempo esgotado abrindo a conexão segura")),
          OVERALL_TIMEOUT_MS,
        );
      }),
    ]);
  } catch (error) {
    if (connectTimer) clearTimeout(connectTimer);
    const detail = error instanceof Error ? error.message : String(error);
    return spec.makeResult(
      detail.includes("tempo esgotado") ? "timeout" : "network-error",
      `Não alcancei o MQTTY para ${spec.purpose}: ${detail}.`,
      null,
      null,
    );
  }
  if (connectTimer) clearTimeout(connectTimer);

  return new Promise<R>((resolve) => {
    let done = false;
    let phase:
      | "upgrade"
      | "awaiting-connack"
      | "awaiting-suback"
      | "collecting-retained"
      | "awaiting-confirm" = "upgrade";
    let httpBuffer = Buffer.alloc(0);
    let wsBuffer = Buffer.alloc(0);
    let mqttBuffer = Buffer.alloc(0);
    let statePayload: string | null = null;
    let availability: "online" | "offline" | null = null;
    let published = false;
    let puback = false;
    let retainedTimer: ReturnType<typeof setTimeout> | null = null;
    let confirmTimer: ReturnType<typeof setTimeout> | null = null;
    let pubackTimer: ReturnType<typeof setTimeout> | null = null;

    const finish = (result: R) => {
      if (done) return;
      done = true;
      clearTimeout(overallTimer);
      if (retainedTimer) clearTimeout(retainedTimer);
      if (confirmTimer) clearTimeout(confirmTimer);
      if (pubackTimer) clearTimeout(pubackTimer);
      try {
        if (phase !== "upgrade") {
          socket.write(wsFrame(0x2, mqttPacket(0xe0, Buffer.alloc(0))));
        }
        socket.write(wsFrame(0x8, Buffer.alloc(0)));
      } catch {
        // Socket already gone.
      }
      socket.destroy();
      resolve(result);
    };

    const failWith = (outcome: string, message: string): R =>
      spec.makeResult(outcome, message, statePayload, availability);

    const overallTimer = setTimeout(() => {
      finish(
        failWith(
          "timeout",
          `Tempo esgotado tentando ${spec.purpose} pelo MQTTY. Tente de novo.`,
        ),
      );
    }, OVERALL_TIMEOUT_MS + spec.confirmWaitMs);

    const decideAndPublish = () => {
      if (done || published || phase !== "collecting-retained") return;
      if (retainedTimer) clearTimeout(retainedTimer);
      if (availability === "offline") {
        finish(
          failWith(
            "board-offline",
            `A placa consta offline, então o comando para ${spec.purpose} não foi enviado (ele não fica guardado no broker). Quando a placa voltar, peça de novo.`,
          ),
        );
        return;
      }
      const precheck = spec.precheck(statePayload);
      if (precheck) {
        finish(failWith(precheck.outcome, precheck.message));
        return;
      }
      phase = "awaiting-confirm";
      published = true;
      socket.write(wsFrame(0x2, publishCommandPacket(spec.payload)));
      pubackTimer = setTimeout(() => {
        if (!puback) {
          finish(
            failWith(
              "no-permission",
              `O MQTTY não confirmou a publicação do comando em ${CMD_TOPIC}. A credencial salva pode não ter permissão de publicar nesse tópico — confira no painel do MQTTY se a credencial esp32-clima pode publicar no prefixo esp32-clima.`,
            ),
          );
        }
      }, PUBACK_WAIT_MS);
      confirmTimer = setTimeout(() => {
        finish(
          failWith("sent-unconfirmed", spec.unconfirmedMessage(statePayload)),
        );
      }, spec.confirmWaitMs);
    };

    const checkConfirmed = () => {
      if (!published || !puback) return;
      const verdict = spec.evaluate(statePayload);
      if (verdict) finish(failWith(verdict.outcome, verdict.message));
    };

    const handlePublish = (flags: number, body: Buffer) => {
      if (body.length < 2) return;
      const topicLength = body.readUInt16BE(0);
      const topic = body.subarray(2, 2 + topicLength).toString("utf8");
      let offset = 2 + topicLength;
      const qos = (flags >> 1) & 0x03;
      if (qos > 0) offset += 2;
      const payload = body.subarray(offset).toString("utf8");
      if (topic === STATE_TOPIC) {
        statePayload = payload;
      } else if (topic === AVAILABILITY_TOPIC) {
        const value = payload.trim().toLowerCase();
        if (value === "online" || value === "offline") availability = value;
      }
      if (phase === "collecting-retained") {
        // Retained state + presence both in: decide now instead of
        // waiting out the retained window.
        if (statePayload !== null && availability !== null) {
          decideAndPublish();
        }
      } else if (phase === "awaiting-confirm") {
        checkConfirmed();
      }
    };

    const drainMqtt = () => {
      for (;;) {
        if (mqttBuffer.length < 2) return;
        let multiplier = 1;
        let remaining = 0;
        let pos = 1;
        let complete = false;
        while (pos < mqttBuffer.length && pos <= 4) {
          const byte = mqttBuffer[pos] ?? 0;
          remaining += (byte & 0x7f) * multiplier;
          pos += 1;
          if ((byte & 0x80) === 0) {
            complete = true;
            break;
          }
          multiplier *= 128;
        }
        if (!complete || mqttBuffer.length < pos + remaining) return;
        const header = mqttBuffer[0] ?? 0;
        const body = mqttBuffer.subarray(pos, pos + remaining);
        mqttBuffer = mqttBuffer.subarray(pos + remaining);
        const type = header & 0xf0;
        if (type === 0x20) {
          const rc = body[1] ?? 0;
          if (rc === 0) {
            phase = "awaiting-suback";
            socket.write(wsFrame(0x2, subscribePacket()));
          } else if (rc === 4) {
            finish(
              failWith(
                "auth-error",
                "O MQTTY recusou o login: usuário ou senha não conferem. Confira a credencial esp32-clima salva no painel.",
              ),
            );
            return;
          } else if (rc === 3) {
            finish(
              failWith(
                "broker-busy",
                "O MQTTY recusou a conexão do comando (código 3: servidor indisponível — slots de aparelho cheios ou conexões demais por minuto). Espere um pouco e peça de novo.",
              ),
            );
            return;
          } else if (rc === 5) {
            finish(
              failWith(
                "no-permission",
                "O MQTTY recusou o login por falta de permissão. Confira se a credencial salva é a esp32-clima, limitada ao prefixo esp32-clima.",
              ),
            );
            return;
          } else {
            finish(
              failWith(
                "network-error",
                `O MQTTY recusou a conexão do comando (código ${rc} do protocolo MQTT).`,
              ),
            );
            return;
          }
        } else if (type === 0x90) {
          const granted = [...body.subarray(2)];
          if (granted.length === 0 || granted.some((g) => g === 0x80)) {
            finish(
              failWith(
                "no-permission",
                `O login passou, mas o MQTTY negou a leitura dos tópicos ${STATE_TOPIC} e ${AVAILABILITY_TOPIC}, então o comando não foi enviado. Confira a credencial esp32-clima.`,
              ),
            );
            return;
          }
          phase = "collecting-retained";
          retainedTimer = setTimeout(decideAndPublish, RETAINED_WAIT_MS);
          if (statePayload !== null && availability !== null) {
            decideAndPublish();
          }
        } else if (type === 0x40) {
          // PUBACK for our QoS 1 command publish.
          puback = true;
          if (pubackTimer) clearTimeout(pubackTimer);
          checkConfirmed();
        } else if (type === 0x30) {
          handlePublish(header & 0x0f, Buffer.from(body));
          if (done) return;
        }
      }
    };

    socket.on("data", (chunk: Buffer) => {
      if (done) return;
      if (phase === "upgrade") {
        httpBuffer = Buffer.concat([httpBuffer, chunk]);
        const end = httpBuffer.indexOf("\r\n\r\n");
        if (end < 0) {
          if (httpBuffer.length > 16384) {
            finish(
              failWith(
                "network-error",
                "O MQTTY respondeu de forma inesperada à abertura do WebSocket.",
              ),
            );
          }
          return;
        }
        const head = httpBuffer.subarray(0, end).toString("latin1");
        if (!/^HTTP\/1\.[01] 101/.test(head)) {
          finish(
            failWith(
              "network-error",
              `O MQTTY não aceitou o WebSocket seguro (${head.split("\r\n")[0] || "sem resposta"}).`,
            ),
          );
          return;
        }
        phase = "awaiting-connack";
        const rest = httpBuffer.subarray(end + 4);
        httpBuffer = Buffer.alloc(0);
        socket.write(wsFrame(0x2, connectPacket(username, password)));
        if (rest.length > 0) {
          chunk = Buffer.from(rest);
        } else {
          return;
        }
      }
      wsBuffer = Buffer.concat([wsBuffer, chunk]);
      const { frames, rest } = parseWsFrames(wsBuffer);
      wsBuffer = Buffer.from(rest);
      for (const frame of frames) {
        if (frame.opcode === 0x9) {
          socket.write(wsFrame(0xa, frame.payload)); // ping -> pong
        } else if (frame.opcode === 0x8) {
          finish(
            phase === "awaiting-connack"
              ? failWith(
                  "auth-error",
                  "O MQTTY fechou a conexão antes de aceitar o login. Confira a credencial esp32-clima salva no painel.",
                )
              : published && !puback
                ? failWith(
                    "no-permission",
                    `O MQTTY fechou a conexão sem confirmar a publicação em ${CMD_TOPIC}. A credencial salva pode não ter permissão de publicar nesse tópico — confira no painel do MQTTY.`,
                  )
                : failWith(
                    "network-error",
                    `A conexão com o MQTTY caiu antes de ${spec.purpose}.`,
                  ),
          );
          return;
        } else if (frame.opcode === 0x2 || frame.opcode === 0x0) {
          mqttBuffer = Buffer.concat([mqttBuffer, frame.payload]);
          drainMqtt();
          if (done) return;
        }
      }
    });

    socket.on("error", (error: Error) => {
      finish(
        failWith(
          "network-error",
          `A conexão do comando com o MQTTY falhou: ${error.message}.`,
        ),
      );
    });
    socket.on("close", () => {
      if (done) return;
      finish(
        phase === "awaiting-connack"
          ? failWith(
              "auth-error",
              "O MQTTY fechou a conexão antes de aceitar o login. Confira a credencial esp32-clima salva no painel.",
            )
          : published && !puback
            ? failWith(
                "no-permission",
                `O MQTTY fechou a conexão sem confirmar a publicação em ${CMD_TOPIC}. A credencial salva pode não ter permissão de publicar nesse tópico — confira no painel do MQTTY.`,
              )
            : failWith(
                "network-error",
                `A conexão com o MQTTY caiu antes de ${spec.purpose}.`,
              ),
      );
    });

    const key = randomBytes(16).toString("base64");
    socket.write(
      `GET /mqtt HTTP/1.1\r\nHost: ${BROKER_HOST}:${BROKER_PORT}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Protocol: mqtt\r\n\r\n`,
    );
  });
}

async function sendDisplayCommand(args: {
  username: string;
  password: string;
  on: boolean;
}): Promise<DisplayResult> {
  const on = args.on;
  const label = on ? "ligar" : "desligar";
  return sendBoardCommand<DisplayResult>(args, {
    payload: on ? "display=on" : "display=off",
    purpose: `${label} o display`,
    confirmWaitMs: DISPLAY_CONFIRM_WAIT_MS,
    precheck: () => null,
    evaluate: (statePayload) =>
      displayOnFromPayload(statePayload) === on
        ? {
            outcome: "ok",
            message: on
              ? "Display ligado — a placa confirmou."
              : "Display desligado — a placa confirmou.",
          }
        : null,
    unconfirmedMessage: (statePayload) =>
      displayOnFromPayload(statePayload) === null
        ? `Comando de ${label} o display enviado, mas a placa não confirmou: o estado dela ainda não traz display_on (firmware anterior à v1.2.0 ignora esse comando). Grave a v1.2.0 para o controle funcionar e confirmar.`
        : `Comando de ${label} o display enviado e aceito pelo MQTTY, mas a placa ainda não confirmou a troca no estado dela. Confira a telinha; se não mudou, peça de novo.`,
    makeResult: (outcome, message, statePayload, availability) => ({
      outcome: outcome as DisplayResult["outcome"],
      message,
      statePayload,
      availability,
      displayOn: displayOnFromPayload(statePayload),
    }),
  });
}

async function sendLightCommand(args: {
  username: string;
  password: string;
  mode: "dark" | "light" | "reset";
}): Promise<LightResult> {
  const mode = args.mode;
  const purpose =
    mode === "dark"
      ? "calibrar o escuro da iluminação"
      : mode === "light"
        ? "calibrar o claro da iluminação"
        : "apagar a calibração da iluminação";
  // Baseline from the retained state, captured in precheck. The board
  // force-publishes right after applying the command, but that first
  // republish still carries the previous reading (same sequence, old
  // percentage) — only a state with a newer sequence was measured
  // with the new calibration, so confirmation waits for that (the
  // next regular publish, 10s by default).
  let baselineSequence: number | null = null;
  let baselineCalibrated: boolean | null = null;
  const pctLabel = (statePayload: string | null): string => {
    const pct = stateField(statePayload, "light_pct");
    return typeof pct === "number"
      ? `${pct.toFixed(1).replace(".", ",")}%`
      : "—";
  };
  return sendBoardCommand<LightResult>(args, {
    payload:
      mode === "dark"
        ? "light=cal_dark"
        : mode === "light"
          ? "light=cal_light"
          : "light=cal_reset",
    purpose,
    confirmWaitMs: 15000,
    precheck: (statePayload) => {
      const sequence = stateField(statePayload, "sequence");
      baselineSequence = typeof sequence === "number" ? sequence : null;
      const calibrated = stateField(statePayload, "light_calibrated");
      baselineCalibrated =
        typeof calibrated === "boolean" ? calibrated : null;
      if (statePayload !== null && baselineCalibrated === null) {
        const firmware = stateField(statePayload, "firmware");
        return {
          outcome: "unsupported-firmware",
          message: `A placa está na v${typeof firmware === "string" && firmware ? firmware : "?"} e o estado dela ainda não traz os campos de iluminação: esse firmware não tem o LDR nem aceita calibração (isso vem com a v1.5.0). O comando não foi enviado.`,
        };
      }
      return null;
    },
    evaluate: (statePayload) => {
      const sequence = stateField(statePayload, "sequence");
      const fresh =
        typeof sequence === "number" &&
        (baselineSequence === null || sequence > baselineSequence);
      if (!fresh) return null;
      const calibrated = stateField(statePayload, "light_calibrated");
      const pct = stateField(statePayload, "light_pct");
      if (mode === "reset") {
        return calibrated === false
          ? {
              outcome: "ok",
              message:
                "Calibração da iluminação apagada — a placa confirmou (sem calibração). O percentual volta a ser só a fração bruta do sensor até calibrar escuro e claro de novo.",
            }
          : null;
      }
      if (calibrated === true && typeof pct === "number") {
        const atEnd = mode === "dark" ? pct <= 15 : pct >= 85;
        if (atEnd) {
          return {
            outcome: "ok",
            message:
              mode === "dark"
                ? `Escuro calibrado — a placa confirmou: iluminação em ${pctLabel(statePayload)} com a calibração válida.`
                : `Claro calibrado — a placa confirmou: iluminação em ${pctLabel(statePayload)} com a calibração válida.`,
          };
        }
      }
      return null;
    },
    unconfirmedMessage: (statePayload) => {
      const calibrated = stateField(statePayload, "light_calibrated");
      if (calibrated === null) {
        return "Comando de calibração enviado e aceito pelo MQTTY, mas a placa não confirmou: o estado dela ainda não traz os campos de iluminação (firmware anterior à v1.5.0 ignora esse comando).";
      }
      if (mode === "reset") {
        return "Comando para apagar a calibração enviado e aceito pelo MQTTY, mas a placa ainda mostra a calibração válida no estado dela. Confira a iluminação no painel em seguida; se continuar calibrada, peça de novo.";
      }
      if (calibrated === false) {
        const other = mode === "dark" ? "claro" : "escuro";
        const condition =
          mode === "dark"
            ? "luz total no sensor"
            : "escuro total no sensor";
        return `Comando enviado e a placa republicou o estado, mas a iluminação continua sem calibração completa (${pctLabel(statePayload)}, percentual bruto do sensor). Se este foi o primeiro ponto, ele ficou guardado na placa: agora deixe ${condition} e calibre o ${other} para fechar a calibração. Se os dois pontos já tinham sido calibrados, a placa pode ter recusado este por escuro e claro estarem perto demais — refaça com diferença maior entre escuro total e luz total, mantendo cada condição até confirmar.`;
      }
      return `Comando enviado e aceito pelo MQTTY, mas a placa não confirmou a calibração nova: ela segue calibrada e a iluminação está em ${pctLabel(statePayload)}, longe do ${mode === "dark" ? "0% do escuro" : "100% do claro"}. A placa recusa um ponto que deixe escuro e claro perto demais, ou a luz mudou durante a espera — mantenha ${mode === "dark" ? "o escuro total" : "a luz total"} no sensor e peça de novo.`;
    },
    makeResult: (outcome, message, statePayload, availability) => {
      const pct = stateField(statePayload, "light_pct");
      const calibrated = stateField(statePayload, "light_calibrated");
      return {
        outcome: outcome as LightResult["outcome"],
        message,
        statePayload,
        availability,
        lightPct: typeof pct === "number" ? pct : null,
        lightCalibrated: typeof calibrated === "boolean" ? calibrated : null,
      };
    },
  });
}

async function sendNightCommand(args: {
  username: string;
  password: string;
  mode: "auto" | "on" | "off";
}): Promise<NightResult> {
  const mode = args.mode;
  const modeLabel =
    mode === "auto" ? "automático" : mode === "on" ? "ligado" : "desligado";
  const purpose = `pôr o modo noturno em ${modeLabel}`;
  const activeLabel = (statePayload: string | null): string => {
    const active = nightActiveFromPayload(statePayload);
    return active === true
      ? " Noturno ativo agora (OLED no brilho mínimo e LED de publicação apagado)."
      : active === false
        ? " Noturno inativo agora."
        : "";
  };
  return sendBoardCommand<NightResult>(args, {
    payload: `night=${mode}`,
    purpose,
    confirmWaitMs: NIGHT_CONFIRM_WAIT_MS,
    precheck: (statePayload) => {
      // A retained state without night_mode is firmware before
      // v1.6.0, which does not have night mode: it would ignore the
      // command, so do not publish and say exactly that.
      if (statePayload !== null && nightModeFromPayload(statePayload) === null) {
        const firmware = stateField(statePayload, "firmware");
        return {
          outcome: "unsupported-firmware",
          message: `A placa está na v${typeof firmware === "string" && firmware ? firmware : "?"} e o estado dela ainda não traz night_mode: esse firmware não tem o modo noturno (isso vem com a v1.6.0). O comando não foi enviado — aguardando a placa voltar na v1.6.0.`,
        };
      }
      return null;
    },
    evaluate: (statePayload) =>
      nightModeFromPayload(statePayload) === mode
        ? {
            outcome: "ok",
            message:
              (mode === "auto"
                ? "Modo noturno automático — a placa confirmou. Ela entra sozinha quando a iluminação calibrada ficar abaixo de 5% por 30 s e sai acima de 10% por 10 s; sem calibração da luz, o automático não entra."
                : mode === "on"
                  ? "Modo noturno ligado — a placa confirmou."
                  : "Modo noturno desligado — a placa confirmou; ela não entra no noturno sozinha.") +
              activeLabel(statePayload),
          }
        : null,
    unconfirmedMessage: (statePayload) =>
      nightModeFromPayload(statePayload) === null
        ? "Comando do modo noturno enviado e aceito pelo MQTTY, mas a placa não confirmou: o estado dela ainda não traz night_mode (firmware anterior à v1.6.0 ignora esse comando). Aguardando a placa voltar na v1.6.0."
        : `Comando para ${purpose} enviado e aceito pelo MQTTY, mas a placa ainda não confirmou a troca no estado dela (ela segue em ${nightModeFromPayload(statePayload)}). Confira o modo noturno no painel em seguida; se não mudou, peça de novo.`,
    makeResult: (outcome, message, statePayload, availability) => ({
      outcome: outcome as NightResult["outcome"],
      message,
      statePayload,
      availability,
      nightMode: nightModeFromPayload(statePayload),
      nightActive: nightActiveFromPayload(statePayload),
    }),
  });
}

// Verdict for one republished state after motion=calibrate, against
// the counters captured from the retained state in precheck.
// Fail-closed, in this order:
// - failCount increased -> the attempt was refused/expired: fast
//   honest error, even if the same state also shows a baseline
//   increase (that increase cannot be attributed to this attempt
//   with certainty — e.g. a previous attempt applying late while
//   this one failed — so the owner retries standing still instead
//   of being told a possibly-false success).
// - baselineCount increased (and the sensor is present with a valid
//   baseline in that same state) -> confirmed; this is the ONLY
//   path to "ok". Sequence/mpu_ok/motion_baseline_ok alone never
//   confirm: they are true on every periodic republish.
// - anything else (counters unchanged, decreased after a reboot,
//   or absent on legacy/intermediate firmware) -> no verdict; the
//   wait ends in the honest unconfirmed message below.
function motionCalibrationVerdict(
  before: MotionCounters,
  statePayload: string | null,
): CommandVerdict | null {
  const after = motionCountersFromPayload(statePayload);
  if (
    before.failCount !== null &&
    after.failCount !== null &&
    after.failCount > before.failCount
  ) {
    return {
      outcome: "calibration-refused",
      message:
        "Calibração recusada — estação em movimento ou sem repouso: a placa contou uma recusa (motion_calibrate_fail_count aumentou) e a nova baseline não foi aplicada. Deixe a estação totalmente parada, na posição normal de uso, sem encostar nela, e peça de novo.",
    };
  }
  if (
    before.baselineCount !== null &&
    after.baselineCount !== null &&
    after.baselineCount > before.baselineCount &&
    mpuOkFromPayload(statePayload) === true &&
    motionBaselineOkFromPayload(statePayload) === true
  ) {
    return {
      outcome: "ok",
      message:
        "Referência de movimento recalibrada — a placa confirmou (motion_baseline_count aumentou: nova baseline aplicada, sensor presente e baseline válida). A partir de agora, mexida e inclinação são medidas a partir desta posição.",
    };
  }
  return null;
}

// Timeout without a verdict: say exactly what did not happen, never
// dress it as success. Counters absent means the firmware cannot
// prove a calibration either way (legacy/intermediate); counters
// present but unmoved means no application and no refusal was seen.
function motionUnconfirmedMessage(
  before: MotionCounters,
  statePayload: string | null,
): string {
  if (mpuOkFromPayload(statePayload) === null) {
    return "Comando de recalibração enviado e aceito pelo MQTTY, mas a placa não confirmou: o estado dela ainda não traz os campos do MPU-6050 (firmware anterior à v1.8.0 ignora esse comando). Aguardando a placa voltar na v1.8.0.";
  }
  if (mpuOkFromPayload(statePayload) === false) {
    return "Comando de recalibração enviado, mas o MPU-6050 parou de responder na placa (mpu_ok=false) e a baseline não foi confirmada. Confira a fiação (3V3, GND, SDA GPIO8, SCL GPIO9, INT GPIO5) e peça de novo.";
  }
  const after = motionCountersFromPayload(statePayload);
  if (
    before.baselineCount === null ||
    before.failCount === null ||
    after.baselineCount === null ||
    after.failCount === null
  ) {
    return "Comando de recalibração enviado e aceito pelo MQTTY, mas SEM confirmação: esse firmware ainda não publica motion_baseline_count/motion_calibrate_fail_count, então não há como provar se a baseline foi aplicada — não considere recalibrado. Confira a aba Movimento e, com o firmware que publica os contadores, peça de novo com a estação imóvel.";
  }
  if (
    after.baselineCount > before.baselineCount &&
    motionBaselineOkFromPayload(statePayload) !== true
  ) {
    return `Comando de recalibração enviado e aceito pelo MQTTY, mas SEM confirmação: motion_baseline_count aumentou (${before.baselineCount} → ${after.baselineCount}), porém a placa não mostra baseline válida (motion_baseline_ok=${motionBaselineOkFromPayload(statePayload)}). Confira a aba Movimento e o sensor antes de considerar recalibrado.`;
  }
  if (motionBaselineOkFromPayload(statePayload) === false) {
    return `Comando de recalibração enviado e aceito pelo MQTTY, mas a placa ainda mostra a baseline inválida e os contadores não mudaram (calibrações ${after.baselineCount}, recusas ${after.failCount}) — sem confirmação. Deixe a estação totalmente parada, na posição normal de uso, e peça de novo sem encostar nela até confirmar.`;
  }
  return `Comando de recalibração enviado e aceito pelo MQTTY, mas a placa não confirmou: os contadores não mudaram (calibrações ${after.baselineCount}, recusas ${after.failCount}), então nenhuma baseline nova foi aplicada nem recusada no prazo — não considere recalibrado. Confira a aba Movimento; com a estação imóvel, peça de novo.`;
}

async function sendMotionCommand(args: {
  username: string;
  password: string;
}): Promise<MotionResult> {
  // Counters from the retained state, captured in precheck: only an
  // increase against these values proves anything about THIS
  // attempt (see motionCalibrationVerdict). Null on firmware
  // without the counters — the command is still sent (that firmware
  // does recalibrate), but it can never be confirmed here.
  let countersBefore: MotionCounters = {
    baselineCount: null,
    failCount: null,
  };
  return sendBoardCommand<MotionResult>(args, {
    payload: "motion=calibrate",
    purpose: "recalibrar a referência de movimento",
    confirmWaitMs: 15000,
    precheck: (statePayload) => {
      countersBefore = motionCountersFromPayload(statePayload);
      if (statePayload !== null && mpuOkFromPayload(statePayload) === null) {
        const firmware = stateField(statePayload, "firmware");
        return {
          outcome: "unsupported-firmware",
          message: `A placa está na v${typeof firmware === "string" && firmware ? firmware : "?"} e o estado dela ainda não traz os campos do MPU-6050: esse firmware não tem o sensor de movimento (isso vem com a v1.8.0). O comando não foi enviado — aguardando a placa voltar na v1.8.0.`,
        };
      }
      if (mpuOkFromPayload(statePayload) === false) {
        return {
          outcome: "sensor-absent",
          message:
            "O MPU-6050 não está respondendo na placa (mpu_ok=false), então não há o que recalibrar e o comando não foi enviado. Confira 3V3, GND, SDA no GPIO8, SCL no GPIO9 (endereço 0x68) e o INT no GPIO5.",
        };
      }
      return null;
    },
    evaluate: (statePayload) =>
      motionCalibrationVerdict(countersBefore, statePayload),
    unconfirmedMessage: (statePayload) =>
      motionUnconfirmedMessage(countersBefore, statePayload),
    makeResult: (outcome, message, statePayload, availability) => ({
      outcome: outcome as MotionResult["outcome"],
      message,
      statePayload,
      availability,
      mpuOk: mpuOkFromPayload(statePayload),
      motionBaselineOk: motionBaselineOkFromPayload(statePayload),
      motionBaselineCount:
        motionCountersFromPayload(statePayload).baselineCount,
      motionCalibrateFailCount:
        motionCountersFromPayload(statePayload).failCount,
    }),
  });
}

async function sendOtaCommand(args: {
  username: string;
  password: string;
  url: string;
  sha256: string;
  expectedVersion: string | null;
}): Promise<OtaResult> {
  const expectedVersion = args.expectedVersion;
  // Baseline from the retained state, captured in precheck: which
  // firmware was running and whether an old ota_error was already
  // sitting there (a republished state still carrying that same old
  // error is not a rejection of this command — the board processes
  // the command before its next publish, and an accepted OTA only
  // flips ota to "downloading" when the download actually starts).
  let firmwareBefore: string | null = null;
  let baselineOta: string | null = null;
  let baselineError: string | null = null;
  const versionLabel = expectedVersion ? ` para a v${expectedVersion}` : "";
  return sendBoardCommand<OtaResult>(args, {
    payload: `ota=${args.url}|${args.sha256}`,
    purpose: "disparar a atualização do firmware",
    confirmWaitMs: OTA_CONFIRM_WAIT_MS,
    precheck: (statePayload) => {
      const firmware = stateField(statePayload, "firmware");
      firmwareBefore =
        typeof firmware === "string" && firmware ? firmware.slice(0, 32) : null;
      const ota = stateField(statePayload, "ota");
      baselineOta = typeof ota === "string" ? ota : null;
      const error = stateField(statePayload, "ota_error");
      baselineError = typeof error === "string" ? error : null;
      if (statePayload !== null && baselineOta === null) {
        return {
          outcome: "unsupported-firmware",
          message: `A placa está na v${firmwareBefore ?? "?"} e o estado dela ainda não traz o campo ota: esse firmware não aceita comando de atualização (isso vem com a v1.3.2). O comando não foi enviado — a primeira gravação com OTA precisa ser via USB, com esquema de partições com slots OTA.`,
        };
      }
      if (baselineOta === "downloading") {
        const progress = stateField(statePayload, "ota_progress");
        return {
          outcome: "already-downloading",
          message: `A placa já está baixando uma atualização${typeof progress === "number" ? ` (${Math.round(progress)}%)` : ""}, então nenhum comando novo foi enviado. Acompanhe pelo estado dela (ota/ota_progress) até ela reiniciar na versão nova.`,
        };
      }
      return null;
    },
    evaluate: (statePayload) => {
      const ota = stateField(statePayload, "ota");
      if (ota === "downloading") {
        const progress = stateField(statePayload, "ota_progress");
        return {
          outcome: "ok",
          message: `Atualização${versionLabel} disparada — a placa confirmou e já está baixando o firmware${typeof progress === "number" ? ` (${Math.round(progress)}%)` : ""}. Ela só grava e reinicia se o SHA-256 conferir; acompanhe pelo estado dela até voltar${expectedVersion ? ` na v${expectedVersion}` : " na versão nova"} (prazo do download na placa: 5 minutos).`,
        };
      }
      const firmware = stateField(statePayload, "firmware");
      if (
        expectedVersion &&
        firmware === expectedVersion &&
        firmwareBefore !== null &&
        firmwareBefore !== expectedVersion &&
        ota === "idle"
      ) {
        return {
          outcome: "completed",
          message: `Atualização concluída — a placa já voltou na v${expectedVersion} e está em espera (ota idle).`,
        };
      }
      if (ota === "error") {
        const error = stateField(statePayload, "ota_error");
        const errorText = typeof error === "string" ? error : null;
        // A fresh rejection (idle before, or a new error text) is the
        // board refusing this command — cooldown of 10 minutes
        // between attempts is the usual cause.
        if (baselineOta !== "error" || errorText !== baselineError) {
          return {
            outcome: "rejected",
            message: `A placa recusou a atualização${errorText ? `: ${errorText}` : ""}. Ela continua na v${firmwareBefore ?? "atual"}; se for o cooldown, aguarde 10 minutos entre tentativas e peça de novo.`,
          };
        }
      }
      return null;
    },
    unconfirmedMessage: (statePayload) => {
      const ota = stateField(statePayload, "ota");
      const error = stateField(statePayload, "ota_error");
      if (ota === null) {
        return "Comando de atualização enviado e aceito pelo MQTTY, mas a placa não confirmou: o estado dela ainda não traz o campo ota (firmware anterior à v1.3.2 ignora esse comando). Grave a v1.3.2 ou mais nova via USB para o OTA automático funcionar.";
      }
      if (ota === "error" && typeof error === "string") {
        return `Comando de atualização enviado, mas a placa não entrou em download e o estado dela mostra ota=error (${error}) — pode ser o cooldown de 10 minutos entre tentativas. Ela continua na v${firmwareBefore ?? "atual"}; aguarde e peça de novo.`;
      }
      return `Comando de atualização${versionLabel} enviado e aceito pelo MQTTY, mas a placa ainda não confirmou o início do download no estado dela. Confira o estado (ota/ota_progress) em seguida; se continuar em espera, peça de novo respeitando o cooldown de 10 minutos.`;
    },
    makeResult: (outcome, message, statePayload, availability) => ({
      outcome: outcome as OtaResult["outcome"],
      message,
      statePayload,
      availability,
      firmwareBefore,
    }),
  });
}

export const privilegedHandlers = definePrivilegedHandlers(privileged, {
  readSensorState,
  sendDisplayCommand,
  sendLightCommand,
  sendNightCommand,
  sendMotionCommand,
  sendOtaCommand,
});
