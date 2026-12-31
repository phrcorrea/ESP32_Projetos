// Backend MQTT client for the sensor board: reads its retained state
// and, since o dono asked for display control in the panel, publishes exactly one
// command — display=on or display=off — to esp32-clima/cmd, never
// retained, confirming through the display_on field the board
// force-publishes in its state right after applying the command
// (firmware v1.2.0+). No other command is ever published.
//
// Why here and not in the browser: the Space iframe could not complete
// the WSS subscription to broker.mqtty.com:8884, so the read moved to the backend. The
// esp32-clima credential stays server-side: it arrives as this contract's
// argument from the action that loaded it from live_config, and is never
// returned to the browser, logged, or included in any message.
//
// Transport, proven from this VM: direct TLS to the broker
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
// grace never runs at all.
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
  // refused connections with code 3. One fixed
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

// QoS 1 publish of the one command this panel may send, never
// retained: a retained display=off would re-apply on every board
// reconnect and fight o dono turning it back on.
function publishDisplayPacket(on: boolean): Buffer {
  const body = Buffer.concat([
    encodeString(CMD_TOPIC),
    Buffer.from([0, 2]), // packet id 2, awaited in the PUBACK
    Buffer.from(on ? "display=on" : "display=off", "utf8"),
  ]);
  return mqttPacket(0x32, body); // PUBLISH, QoS 1, retain 0
}

function displayOnFromPayload(payload: string | null): boolean | null {
  if (!payload) return null;
  try {
    const parsed = JSON.parse(payload) as Record<string, unknown>;
    return typeof parsed.display_on === "boolean" ? parsed.display_on : null;
  } catch {
    return null;
  }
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
  // Phase timings, reported in the result message:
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
  // was delivered 18s late.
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

// ---- The display command ----
//
// One connection, same fixed client ID and gate as the reader: subscribe
// to state + availability, look at the retained values first (an offline
// board never receives a non-retained command, so say so instead of
// pretending), publish display=on/off QoS 1, and wait for the PUBACK
// plus the state the board force-publishes after applying it, whose
// display_on is the real confirmation. Sent-but-unconfirmed is reported
// as exactly that — older firmware ignores the command and never
// publishes display_on.

type DisplayResult = z.infer<
  (typeof privileged)["sendDisplayCommand"]["response"]
>;

const RETAINED_WAIT_MS = 900;
const CONFIRM_WAIT_MS = 6000;
const PUBACK_WAIT_MS = 4000;

async function sendDisplayCommand(args: {
  username: string;
  password: string;
  on: boolean;
}): Promise<DisplayResult> {
  const username = args.username.trim();
  const password = args.password.trim();
  const on = args.on;
  const label = on ? "ligar" : "desligar";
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
    return {
      outcome: detail.includes("tempo esgotado") ? "timeout" : "network-error",
      message: `Não alcancei o MQTTY para ${label} o display: ${detail}.`,
      statePayload: null,
      availability: null,
      displayOn: null,
    };
  }
  if (connectTimer) clearTimeout(connectTimer);

  return new Promise<DisplayResult>((resolve) => {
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

    const finish = (result: DisplayResult) => {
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

    const failWith = (
      outcome: DisplayResult["outcome"],
      message: string,
    ): DisplayResult => ({
      outcome,
      message,
      statePayload,
      availability,
      displayOn: displayOnFromPayload(statePayload),
    });

    const overallTimer = setTimeout(() => {
      finish(
        failWith(
          "timeout",
          `Tempo esgotado tentando ${label} o display pelo MQTTY. Tente de novo.`,
        ),
      );
    }, OVERALL_TIMEOUT_MS + CONFIRM_WAIT_MS);

    const decideAndPublish = () => {
      if (done || published || phase !== "collecting-retained") return;
      if (retainedTimer) clearTimeout(retainedTimer);
      if (availability === "offline") {
        finish(
          failWith(
            "board-offline",
            `A placa consta offline, então o comando de ${label} o display não foi enviado (ele não fica guardado no broker). Quando a placa voltar, peça de novo.`,
          ),
        );
        return;
      }
      phase = "awaiting-confirm";
      published = true;
      socket.write(wsFrame(0x2, publishDisplayPacket(on)));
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
        const displayOn = displayOnFromPayload(statePayload);
        finish(
          failWith(
            "sent-unconfirmed",
            displayOn === null
              ? `Comando de ${label} o display enviado, mas a placa não confirmou: o estado dela ainda não traz display_on (firmware anterior à v1.2.0 ignora esse comando). Grave a v1.2.0 para o controle funcionar e confirmar.`
              : `Comando de ${label} o display enviado e aceito pelo MQTTY, mas a placa ainda não confirmou a troca no estado dela. Confira a telinha; se não mudou, peça de novo.`,
          ),
        );
      }, CONFIRM_WAIT_MS);
    };

    const checkConfirmed = () => {
      if (
        published &&
        puback &&
        displayOnFromPayload(statePayload) === on
      ) {
        finish({
          outcome: "ok",
          message: on
            ? "Display ligado — a placa confirmou."
            : "Display desligado — a placa confirmou.",
          statePayload,
          availability,
          displayOn: on,
        });
      }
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
                    `A conexão com o MQTTY caiu antes de ${label} o display.`,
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
                `A conexão com o MQTTY caiu antes de ${label} o display.`,
              ),
      );
    });

    const key = randomBytes(16).toString("base64");
    socket.write(
      `GET /mqtt HTTP/1.1\r\nHost: ${BROKER_HOST}:${BROKER_PORT}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Protocol: mqtt\r\n\r\n`,
    );
  });
}

export const privilegedHandlers = definePrivilegedHandlers(privileged, {
  readSensorState,
  sendDisplayCommand,
});
