import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { SafeAreaTopScrim } from "@hatch/space-sdk/client";
import {
  Check,
  Heart,
  KeyRound,
  LoaderCircle,
  Music,
  Pause,
  Play,
  Radio,
  Search,
  SkipBack,
  SkipForward,
  Trash2,
  TriangleAlert,
  Volume1,
  Volume2,
  VolumeX,
  Wifi,
  WifiOff,
} from "lucide-react";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import { api, type ApiResponse } from "./api";
import type { Actions } from "../../server/src/actions";

const FIELDS = actionFields<typeof Actions>();

type Status = ApiResponse<typeof api, "getRadioStatus">;
type CommandRow = Status["commands"][number];

const FAMILIES: { name: string; from: number; to: number }[] = [
  { name: "Classic FM", from: 1, to: 3 },
  { name: "Gold", from: 4, to: 4 },
  { name: "Heart", from: 5, to: 11 },
  { name: "Capital", from: 12, to: 17 },
  { name: "Radio X", from: 18, to: 23 },
  { name: "Smooth", from: 24, to: 30 },
  { name: "LBC", from: 31, to: 32 },
  { name: "Chart", from: 33, to: 33 },
];

function timeLabel(iso: string): string {
  return new Date(iso).toLocaleTimeString("pt-BR", {
    hour: "2-digit",
    minute: "2-digit",
  });
}

function StatusBadge({ row }: { row: CommandRow }) {
  if (row.status === "pending")
    return (
      <span className="inline-flex items-center gap-1 text-[var(--amber)]">
        <LoaderCircle size={14} className="animate-spin" aria-hidden />
        enviando…
      </span>
    );
  if (row.status === "sent")
    return (
      <span className="inline-flex items-center gap-1 text-[var(--signal)]">
        <Check size={14} aria-hidden />
        broker aceitou
      </span>
    );
  return (
    <span className="inline-flex items-center gap-1 text-[var(--danger)]">
      <TriangleAlert size={14} aria-hidden />
      falhou
    </span>
  );
}

export function App() {
  const queryClient = useQueryClient();
  const status = useQuery({
    queryKey: ["radio-status"],
    queryFn: () => api.getRadioStatus({}),
    refetchInterval: 2500,
  });
  const data = status.data;
  const liveConfigured = data?.live.configured === true;
  const isOwner = data?.live.isOwner === true;

  // Live board state is read by the Space backend (the browser WSS
  // subscription timed out inside the iframe). The backend owns the
  // reading rhythm: one MQTT connection at a time across every
  // consumer, starts paced 4s apart, exponential backoff when the
  // broker refuses (code 3 on 2026-12-29, when this loop chained a
  // fresh connection ~250ms after each read and MQTTY cut it off).
  // This screen just asks again when the server says to
  // (next_retry_ms), slower while hidden; getRadioStatus re-reads
  // inline when stale as a second line of defense, through the same
  // server gate, so no combination of screens can hammer the broker.
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const refresh = useMutation({
    mutationFn: (force: boolean) => api.refreshBoardState({ force }),
    onSuccess: () => setRefreshError(null),
    onError: (error) =>
      setRefreshError(
        error instanceof Error
          ? error.message
          : "A leitura do estado da placa falhou antes de responder.",
      ),
    // Fire-and-forget: returning the invalidation promise would keep
    // the mutation pending until the status refetch lands, delaying
    // the next chained read.
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ["radio-status"] });
    },
  });
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  // Single entry point for one-off re-reads (manual retry, right after
  // a command): skips while one is already in flight; the loop chains
  // the next read right after it settles anyway.
  const triggerRefresh = (force: boolean) => {
    if (!refreshRef.current.isPending) refreshRef.current.mutate(force);
  };
  const triggerRefreshRef = useRef(triggerRefresh);
  triggerRefreshRef.current = triggerRefresh;
  useEffect(() => {
    if (!liveConfigured || !isOwner) return;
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
      let nextRetryMs = 4000;
      try {
        const result = await refreshRef.current.mutateAsync(false);
        nextRetryMs = result.next_retry_ms;
      } catch {
        // onError already surfaces the failure; keep the loop alive so
        // a transient error heals on the next read.
      }
      if (cancelled) return;
      // Obey the server's pacing/backoff; while hidden, ask less
      // often (getRadioStatus still re-reads inline for Amora).
      schedule(
        document.visibilityState === "visible"
          ? Math.max(250, nextRetryMs)
          : Math.max(8000, nextRetryMs),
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
  }, [liveConfigured, isOwner]);

  const retryLive = () => triggerRefresh(true);

  // After a command goes out, re-read immediately; the continuous loop
  // chains further reads until the board's applied state shows up.
  const refreshAfterCommand = () => {
    if (!liveConfigured || !isOwner) return;
    triggerRefresh(false);
  };

  // Ticking clock for the honest "atualizado há X s" label.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const [notice, setNotice] = useState("");
  const [search, setSearch] = useState("");
  const [volumeDraft, setVolumeDraft] = useState<number | null>(null);
  const [rgbDraft, setRgbDraft] = useState<number | null>(null);

  const send = useMutation({
    mutationFn: (command: string) => api.sendCommand({ command }),
    onSuccess: (result) => {
      setNotice(
        result.status === "failed"
          ? `Não consegui enfileirar: ${result.label}.`
          : `Comando a caminho: ${result.label}.`,
      );
      if (result.status !== "failed") refreshAfterCommand();
    },
    onError: () => setNotice("Não consegui enviar o comando. Tente de novo."),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ["radio-status"] });
    },
  });

  const intended = data?.intended;
  const board = data?.board?.state ?? null;
  const boardReceivedAt = data?.board?.received_at
    ? Date.parse(data.board.received_at)
    : null;
  const availability = data?.board?.availability ?? null;
  const readingStatus = data?.live.readingStatus ?? null;
  const readingCheckedAt = data?.live.readingCheckedAt
    ? Date.parse(data.live.readingCheckedAt)
    : null;
  const nextRetryAt = data?.live.nextRetryAt
    ? Date.parse(data.live.nextRetryAt)
    : null;
  const retryWaitSeconds =
    nextRetryAt !== null
      ? Math.max(0, Math.ceil((nextRetryAt - now) / 1000))
      : 0;
  const boardAgeSeconds =
    boardReceivedAt !== null
      ? Math.max(0, Math.round((now - boardReceivedAt) / 1000))
      : null;
  const isLive =
    readingStatus === "ok" &&
    boardAgeSeconds !== null &&
    boardAgeSeconds < 45;

  // Commands not yet reflected in the board state overlay it, so a tap
  // reflects immediately without pretending the board confirmed. With
  // reads chained back-to-back (plus one right after each command), a read can
  // easily land after the tap but before the board applies it and
  // return the pre-command retained state; comparing only against the
  // read time would snap the screen back until the next read. So a
  // command also overlays while it is still pending (up to 30s) and
  // for a short grace after the broker accepted it, until a read
  // clearly newer than that acceptance shows the board's own state.
  const overlay = useMemo(() => {
    if (!board || boardReceivedAt === null || !data) return null;
    const newer = [...data.commands].reverse().filter((c) => {
      if (c.status === "failed") return false;
      const createdAt = Date.parse(c.created_at);
      if (createdAt > boardReceivedAt) return true;
      if (now - createdAt > 30000) return false;
      if (c.status === "pending") return true;
      const resolvedAt = c.resolved_at ? Date.parse(c.resolved_at) : null;
      return resolvedAt !== null && boardReceivedAt < resolvedAt + 1500;
    });
    if (newer.length === 0) return null;
    const o = {
      station: board.station,
      volume: board.volume,
      playing: board.playing,
      muted: board.muted,
      favorite: board.favorite,
      rgb: board.rgbIntensity,
      rgbMode: board.rgbMode,
    };
    for (const row of newer) {
      const cmd = row.command;
      if (cmd === "next") o.station = o.station >= 33 ? 1 : o.station + 1;
      else if (cmd === "prev") o.station = o.station <= 1 ? 33 : o.station - 1;
      else if (cmd.startsWith("station=")) o.station = Number(cmd.slice(8));
      else if (cmd.startsWith("volume=")) o.volume = Number(cmd.slice(7));
      else if (cmd.startsWith("play=")) o.playing = cmd === "play=1";
      else if (cmd.startsWith("mute=")) o.muted = cmd === "mute=1";
      else if (cmd.startsWith("favorite=")) o.favorite = cmd === "favorite=1";
      else if (cmd.startsWith("rgb_mode=")) o.rgbMode = Number(cmd.slice(9));
      else if (cmd.startsWith("rgb=")) o.rgb = Number(cmd.slice(4));
    }
    return o;
  }, [board, boardReceivedAt, data, now]);

  const effStation = overlay?.station ?? board?.station ?? intended?.station ?? null;
  const effVolume = overlay?.volume ?? board?.volume ?? intended?.volume ?? null;
  const effRgb = overlay?.rgb ?? board?.rgbIntensity ?? intended?.rgb ?? null;
  const effRgbMode = overlay?.rgbMode ?? board?.rgbMode ?? intended?.rgbMode ?? null;
  const playing = overlay?.playing ?? board?.playing ?? intended?.playing ?? false;
  const muted = overlay?.muted ?? board?.muted ?? intended?.muted ?? false;
  const favorite = overlay?.favorite ?? board?.favorite ?? intended?.favorite ?? false;

  const stationName =
    board && effStation === board.station && board.name
      ? board.name
      : effStation != null
        ? data?.stations[effStation - 1]?.name
        : undefined;
  const song =
    board && effStation === board.station
      ? [board.artist, board.title].filter(Boolean).join(" — ")
      : "";
  const lastCommand = data?.commands[0];
  const volume = volumeDraft ?? effVolume ?? 0;
  const rgb = rgbDraft ?? effRgb ?? 0;

  const visibleStations = useMemo(() => {
    const all = data?.stations ?? [];
    const q = search.trim().toLowerCase();
    return q ? all.filter((s) => s.name.toLowerCase().includes(q)) : all;
  }, [data, search]);

  const commitVolume = () => {
    if (volumeDraft !== null && volumeDraft !== effVolume) {
      send.mutate(`volume=${volumeDraft}`);
    }
    setVolumeDraft(null);
  };
  const commitRgb = () => {
    if (rgbDraft !== null && rgbDraft !== effRgb) {
      send.mutate(`rgb=${rgbDraft}`);
    }
    setRgbDraft(null);
  };

  const readingAgeSeconds =
    readingCheckedAt !== null
      ? Math.max(0, Math.round((now - readingCheckedAt) / 1000))
      : null;
  // How long the backend's last MQTT read itself took, so slowness is
  // a number on screen instead of a guess.
  const readingDurationLabel =
    data?.live.readingDurationMs != null
      ? `leitura ${(data.live.readingDurationMs / 1000)
          .toFixed(1)
          .replace(".", ",")}s`
      : null;
  const checking = refresh.isPending;
  const livePill = !liveConfigured ? (
    <span className="inline-flex items-center gap-1 text-[var(--face-dim)]">
      <WifiOff size={14} aria-hidden />
      estado ao vivo desligado
    </span>
  ) : checking && readingStatus === null ? (
    <span className="inline-flex items-center gap-1 text-[var(--amber)]">
      <LoaderCircle size={14} className="animate-spin" aria-hidden />
      lendo o estado da placa…
    </span>
  ) : readingStatus === "ok" ? (
    <span className="inline-flex items-center gap-1 text-[var(--signal)]">
      <Wifi size={14} aria-hidden />
      {availability === "offline"
        ? "placa offline"
        : `placa online · atualizado há ${boardAgeSeconds ?? 0}s${
            readingDurationLabel ? ` · ${readingDurationLabel}` : ""
          }`}
    </span>
  ) : readingStatus === "auth-error" ? (
    <span className="inline-flex items-center gap-1 text-[var(--danger)]">
      <TriangleAlert size={14} aria-hidden />
      credencial de leitura recusada
    </span>
  ) : readingStatus === "no-permission" ? (
    <span className="inline-flex items-center gap-1 text-[var(--danger)]">
      <TriangleAlert size={14} aria-hidden />
      sem permissão nos tópicos da placa
    </span>
  ) : readingStatus === "no-state" ? (
    <span className="inline-flex items-center gap-1 text-[var(--amber)]">
      <TriangleAlert size={14} aria-hidden />
      conectado, sem estado da placa
    </span>
  ) : readingStatus === "broker-busy" ? (
    <span className="inline-flex items-center gap-1 text-[var(--amber)]">
      <TriangleAlert size={14} aria-hidden />
      MQTTY pediu uma pausa
      {retryWaitSeconds > 0 ? ` · nova leitura em ${retryWaitSeconds}s` : ""}
      {boardAgeSeconds !== null ? ` · estado de há ${boardAgeSeconds}s` : ""}
    </span>
  ) : readingStatus === "timeout" || readingStatus === "network-error" ? (
    <span className="inline-flex items-center gap-1 text-[var(--danger)]">
      <WifiOff size={14} aria-hidden />
      backend não alcançou o MQTTY
    </span>
  ) : refreshError && !checking ? (
    <span className="inline-flex items-center gap-1 text-[var(--danger)]">
      <TriangleAlert size={14} aria-hidden />
      leitura da placa falhou
    </span>
  ) : !checking ? (
    <span className="inline-flex items-center gap-1 text-[var(--face-dim)]">
      <WifiOff size={14} aria-hidden />
      aguardando a primeira leitura da placa
    </span>
  ) : (
    <span className="inline-flex items-center gap-1 text-[var(--amber)]">
      <LoaderCircle size={14} className="animate-spin" aria-hidden />
      lendo o estado da placa…
    </span>
  );

  // The reason behind any failed reading, right on the faceplate with a
  // manual retry — never a silent eternal "conectando…".
  const liveProblem =
    liveConfigured && isOwner
      ? readingStatus !== null && readingStatus !== "ok"
        ? (data?.live.readingMessage ?? null)
        : readingStatus === null && refreshError && !checking
          ? `Não consegui ler o estado da placa: ${refreshError}`
          : null
      : null;

  const ageLabel =
    boardAgeSeconds === null
      ? ""
      : boardAgeSeconds < 60
        ? `atualizado há ${boardAgeSeconds}s`
        : `atualizado às ${timeLabel(new Date(boardReceivedAt ?? now).toISOString())}`;
  const sourceLine = board
    ? availability === "offline"
      ? `Placa offline · último estado que ela publicou · ${ageLabel} · estação ${effStation} de 33`
      : isLive
        ? `Da placa, via MQTTY${board.genre ? ` · ${board.genre}` : ""} · ${ageLabel} · estação ${effStation} de 33`
        : `Último estado recebido da placa · ${ageLabel} · estação ${effStation} de 33`
    : effStation != null
      ? `Estação ${effStation} de 33 · último comando enviado por aqui ou pela Amora`
      : "Escolha uma estação abaixo para começar.";

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text)]">
      <SafeAreaTopScrim backgroundColor="var(--bg)" />
      <main className="mx-auto w-full max-w-3xl px-4 pb-10">
        {/* Receiver faceplate */}
        <section
          aria-label="Controles do rádio"
          className="mt-4 rounded-3xl bg-[var(--face)] px-5 pb-6 pt-6 text-[var(--face-text)] shadow-lg"
        >
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[var(--face-dim)]">
            <span className="inline-flex items-center gap-2">
              <Radio size={16} aria-hidden />
              <span className="text-sm font-medium">Rádio ESP32-S3 · via MQTT</span>
            </span>
            <span className="ml-auto text-sm">{livePill}</span>
            {data && data.pendingCount > 0 && (
              <span className="inline-flex items-center gap-1 text-sm text-[var(--amber)]">
                <LoaderCircle size={14} className="animate-spin" aria-hidden />
                enviando
              </span>
            )}
          </div>

          <p className="mt-5 font-[family-name:var(--font-display)] text-4xl font-extrabold leading-tight text-[var(--amber)]">
            {stationName ?? "Nenhuma estação comandada ainda"}
          </p>
          {song && (
            <p className="mt-2 flex items-center gap-2 text-base text-[var(--face-text)]">
              <Music size={16} aria-hidden className="shrink-0 text-[var(--amber)]" />
              <span>{song}</span>
            </p>
          )}
          <p className="mt-1 text-sm text-[var(--face-dim)]">{sourceLine}</p>
          {board && (
            <p className="mt-1 flex flex-wrap gap-x-3 text-sm text-[var(--face-dim)]">
              {board.bufferPercent !== null && (
                <span>buffer {Math.round(board.bufferPercent)}%</span>
              )}
              {!board.radioConnected && <span>stream desconectado</span>}
              {board.favoritesOnly && <span>só favoritas na placa</span>}
              {overlay && <span className="text-[var(--amber)]">comando a caminho da placa…</span>}
            </p>
          )}
          {lastCommand && (
            <p className="mt-3 flex flex-wrap items-center gap-x-2 text-sm">
              <span className="text-[var(--face-dim)]">
                Último comando às {timeLabel(lastCommand.created_at)}:
              </span>
              <span className="font-medium">{lastCommand.label}</span>
              <StatusBadge row={lastCommand} />
            </p>
          )}
          {liveProblem && (
            <div
              role="alert"
              className="mt-4 rounded-2xl bg-[var(--face-2)] px-4 py-3"
            >
              <p className="flex items-start gap-2 text-sm leading-relaxed">
                <TriangleAlert
                  size={16}
                  aria-hidden
                  className="mt-0.5 shrink-0 text-[var(--amber)]"
                />
                <span>{liveProblem}</span>
              </p>
              <button
                type="button"
                onClick={retryLive}
                disabled={checking || retryWaitSeconds > 0}
                className="mt-3 flex h-11 items-center justify-center gap-2 rounded-xl bg-[var(--amber)] px-4 font-medium text-[#241a05] disabled:opacity-60"
              >
                {checking && (
                  <LoaderCircle size={16} className="animate-spin" aria-hidden />
                )}
                {checking
                  ? "Lendo a placa…"
                  : retryWaitSeconds > 0
                    ? `Nova leitura em ${retryWaitSeconds}s`
                    : "Tentar de novo agora"}
              </button>
            </div>
          )}

          {/* Transport */}
          <div className="mt-6 flex items-center justify-center gap-4">
            <button
              type="button"
              aria-label="Estação anterior"
              onClick={() => send.mutate("prev")}
              className="flex h-16 w-16 items-center justify-center rounded-full bg-[var(--face-2)] text-[var(--face-text)] active:bg-[#33291b]"
            >
              <SkipBack size={28} aria-hidden />
            </button>
            <button
              type="button"
              aria-label={playing ? "Pausar" : "Tocar"}
              onClick={() => send.mutate(playing ? "play=0" : "play=1")}
              className="flex h-20 w-20 items-center justify-center rounded-full bg-[var(--amber)] text-[#241a05] active:brightness-110"
            >
              {playing ? (
                <Pause size={36} aria-hidden />
              ) : (
                <Play size={36} aria-hidden />
              )}
            </button>
            <button
              type="button"
              aria-label="Próxima estação"
              onClick={() => send.mutate("next")}
              className="flex h-16 w-16 items-center justify-center rounded-full bg-[var(--face-2)] text-[var(--face-text)] active:bg-[#33291b]"
            >
              <SkipForward size={28} aria-hidden />
            </button>
          </div>

          {/* Volume */}
          <div className="mt-7">
            <div className="flex items-center justify-between text-sm">
              <label htmlFor="volume" className="font-medium">
                Volume
              </label>
              <span className="font-[family-name:var(--font-display)] text-lg font-bold text-[var(--amber)]">
                {effVolume == null && volumeDraft === null
                  ? "—"
                  : `${volume}%`}
              </span>
            </div>
            <div className="mt-1 flex items-center gap-3">
              <button
                type="button"
                aria-label="Diminuir volume"
                onClick={() => send.mutate(`volume=${Math.max(0, volume - 5)}`)}
                className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-[var(--face-2)]"
              >
                <Volume1 size={20} aria-hidden />
              </button>
              <input
                id="volume"
                type="range"
                min={0}
                max={100}
                step={1}
                value={volume}
                aria-label="Volume de 0 a 100"
                onChange={(e) => setVolumeDraft(Number(e.target.value))}
                onPointerUp={commitVolume}
                onKeyUp={commitVolume}
                className="h-11 w-full"
              />
              <button
                type="button"
                aria-label="Aumentar volume"
                onClick={() => send.mutate(`volume=${Math.min(100, volume + 5)}`)}
                className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-[var(--face-2)]"
              >
                <Volume2 size={20} aria-hidden />
              </button>
            </div>
          </div>

          {/* Mute + favorite */}
          <div className="mt-4 grid grid-cols-2 gap-3">
            <button
              type="button"
              aria-pressed={muted}
              onClick={() => send.mutate(muted ? "mute=0" : "mute=1")}
              className={`flex h-12 items-center justify-center gap-2 rounded-2xl font-medium ${
                muted
                  ? "bg-[var(--amber)] text-[#241a05]"
                  : "bg-[var(--face-2)] text-[var(--face-text)]"
              }`}
            >
              <VolumeX size={20} aria-hidden />
              {muted ? "Mudo ligado" : "Mudo"}
            </button>
            <button
              type="button"
              aria-pressed={favorite}
              onClick={() => send.mutate(favorite ? "favorite=0" : "favorite=1")}
              className={`flex h-12 items-center justify-center gap-2 rounded-2xl font-medium ${
                favorite
                  ? "bg-[var(--amber)] text-[#241a05]"
                  : "bg-[var(--face-2)] text-[var(--face-text)]"
              }`}
            >
              <Heart
                size={20}
                aria-hidden
                fill={favorite ? "currentColor" : "none"}
              />
              {favorite ? "Favorita" : "Favoritar"}
            </button>
          </div>

          {notice && (
            <p role="status" className="mt-4 text-sm text-[var(--face-dim)]">
              {notice}
            </p>
          )}
        </section>

        {status.isPending && (
          <p className="py-10 text-center text-[var(--dim)]">Carregando…</p>
        )}
        {status.error && (
          <p className="py-10 text-center text-[var(--danger)]">
            Não consegui carregar o estado do controle.{" "}
            <button
              type="button"
              className="underline"
              onClick={() => status.refetch()}
            >
              Tentar de novo
            </button>
          </p>
        )}

        {data && (
          <>
            {/* Stations */}
            <section aria-label="Estações" className="mt-8">
              <div className="flex items-center justify-between gap-3">
                <h2 className="font-[family-name:var(--font-display)] text-2xl font-bold">
                  Estações
                </h2>
                <div className="relative">
                  <Search
                    size={16}
                    aria-hidden
                    className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[var(--dim)]"
                  />
                  <input
                    type="search"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Buscar estação"
                    aria-label="Buscar estação"
                    className="h-11 w-44 rounded-full border border-[var(--border)] bg-[var(--surface)] pl-9 pr-3 text-base"
                  />
                </div>
              </div>

              {visibleStations.length === 0 && (
                <p className="mt-4 text-[var(--dim)]">
                  Nenhuma estação com esse nome.
                </p>
              )}

              {FAMILIES.map((family) => {
                const items = visibleStations.filter(
                  (s) => s.number >= family.from && s.number <= family.to,
                );
                if (items.length === 0) return null;
                return (
                  <div key={family.name} className="mt-5">
                    <h3 className="text-sm font-semibold uppercase tracking-wide text-[var(--dim)]">
                      {family.name}
                    </h3>
                    <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
                      {items.map((station) => {
                        const active = effStation === station.number;
                        const onBoard = board?.station === station.number;
                        const activeLabel = !active
                          ? null
                          : overlay && !onBoard
                            ? "a caminho"
                            : isLive
                              ? playing
                                ? "tocando"
                                : "na placa"
                              : board
                                ? "última da placa"
                                : "comandada";
                        return (
                          <button
                            key={station.number}
                            type="button"
                            aria-pressed={active}
                            onClick={() =>
                              send.mutate(`station=${station.number}`)
                            }
                            className={`flex min-h-12 items-center gap-3 rounded-2xl border px-4 py-2 text-left ${
                              active
                                ? "border-[var(--amber)] bg-[var(--face)] text-[var(--amber)]"
                                : "border-[var(--border)] bg-[var(--surface)]"
                            }`}
                          >
                            <span
                              className={`w-7 shrink-0 font-[family-name:var(--font-display)] font-bold ${
                                active ? "text-[var(--amber)]" : "text-[var(--dim)]"
                              }`}
                            >
                              {station.number}
                            </span>
                            <span className="font-medium">{station.name}</span>
                            {activeLabel && (
                              <span className="ml-auto text-xs font-semibold uppercase tracking-wide">
                                {activeLabel}
                              </span>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </section>

            {/* RGB */}
            <section
              aria-label="Luz RGB"
              className="mt-8 rounded-3xl border border-[var(--border)] bg-[var(--surface)] px-5 py-5"
            >
              <div className="flex items-center justify-between">
                <h2 className="font-[family-name:var(--font-display)] text-xl font-bold">
                  Luz RGB
                </h2>
                <span className="font-[family-name:var(--font-display)] text-lg font-bold text-[var(--accent)]">
                  {effRgb == null && rgbDraft === null ? "—" : `${rgb}%`}
                </span>
              </div>
              <label htmlFor="rgb" className="mt-2 block text-sm text-[var(--dim)]">
                Brilho
              </label>
              <input
                id="rgb"
                type="range"
                min={0}
                max={100}
                step={1}
                value={rgb}
                aria-label="Brilho do RGB de 0 a 100"
                onChange={(e) => setRgbDraft(Number(e.target.value))}
                onPointerUp={commitRgb}
                onKeyUp={commitRgb}
                className="h-11 w-full"
              />
              <p className="mt-2 text-sm text-[var(--dim)]">Modo</p>
              <div className="mt-1 grid grid-cols-4 gap-2" role="group" aria-label="Modo do RGB">
                {[0, 1, 2, 3].map((mode) => {
                  const active = effRgbMode === mode;
                  return (
                    <button
                      key={mode}
                      type="button"
                      aria-pressed={active}
                      aria-label={`Modo do RGB ${mode}`}
                      onClick={() => send.mutate(`rgb_mode=${mode}`)}
                      className={`h-12 rounded-2xl font-[family-name:var(--font-display)] text-lg font-bold ${
                        active
                          ? "bg-[var(--face)] text-[var(--amber)]"
                          : "border border-[var(--border)] bg-[var(--bg)]"
                      }`}
                    >
                      {mode}
                    </button>
                  );
                })}
              </div>
            </section>

            <LiveConfigSection
              configured={liveConfigured}
              isOwner={data.live.isOwner}
              username={data.live.username}
              readingStatus={readingStatus}
              readingMessage={data.live.readingMessage}
              readingAgeSeconds={readingAgeSeconds}
              readingCheckedLabel={
                readingCheckedAt !== null
                  ? new Date(readingCheckedAt).toLocaleTimeString("pt-BR", {
                      hour: "2-digit",
                      minute: "2-digit",
                      second: "2-digit",
                    })
                  : null
              }
              readingDurationLabel={readingDurationLabel}
              availability={availability}
              checking={checking}
              retryWaitSeconds={retryWaitSeconds}
              onRetry={retryLive}
            />

            {/* History */}
            <section aria-label="Comandos recentes" className="mt-8">
              <h2 className="font-[family-name:var(--font-display)] text-2xl font-bold">
                Comandos recentes
              </h2>
              {data.commands.length === 0 ? (
                <p className="mt-3 text-[var(--dim)]">
                  Nenhum comando enviado por aqui ainda. O primeiro que você
                  tocar aparece nesta lista com o status de envio.
                </p>
              ) : (
                <ul className="mt-3 divide-y divide-[var(--border)] rounded-3xl border border-[var(--border)] bg-[var(--surface)] px-4">
                  {data.commands.map((row) => (
                    <li
                      key={row.id}
                      className="flex flex-wrap items-center gap-x-3 gap-y-1 py-3"
                    >
                      <span className="text-sm text-[var(--dim)]">
                        {timeLabel(row.created_at)}
                      </span>
                      <span className="font-medium">{row.label}</span>
                      <span className="text-xs uppercase tracking-wide text-[var(--dim)]">
                        {row.source === "amora" ? "Amora" : "você"}
                      </span>
                      <span className="ml-auto text-sm">
                        <StatusBadge row={row} />
                      </span>
                      {row.status === "failed" && row.detail && (
                        <span className="w-full text-sm text-[var(--danger)]">
                          {row.detail}
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              )}
              <p className="mt-4 text-sm leading-relaxed text-[var(--dim)]">
                “Broker aceitou” confirma que o comando saiu daqui e chegou ao
                MQTTY. Com o estado ao vivo ligado, o backend lê o que a
                placa publica de verdade, relendo a cada poucos segundos — inclusive
                o que você muda direto nela, no touch ou na página local — e
                a tela mostra há quanto tempo foi a última leitura. Sem ele,
                a tela mostra o último comando enviado, sem inventar o
                estado do rádio.
              </p>
            </section>
          </>
        )}
      </main>
    </div>
  );
}

function LiveConfigSection({
  configured,
  isOwner,
  username,
  readingStatus,
  readingMessage,
  readingAgeSeconds,
  readingCheckedLabel,
  readingDurationLabel,
  availability,
  checking,
  retryWaitSeconds,
  onRetry,
}: {
  configured: boolean;
  isOwner: boolean;
  username: string | null;
  readingStatus: Status["live"]["readingStatus"];
  readingMessage: string | null;
  readingAgeSeconds: number | null;
  readingCheckedLabel: string | null;
  readingDurationLabel: string | null;
  availability: "online" | "offline" | null;
  checking: boolean;
  retryWaitSeconds: number;
  onRetry: () => void;
}) {
  const queryClient = useQueryClient();
  const [showForm, setShowForm] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [cfgUser, setCfgUser] = useState("");
  const [cfgPass, setCfgPass] = useState("");
  const [cfgError, setCfgError] = useState("");
  const [cfgNotice, setCfgNotice] = useState("");

  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ["radio-status"] });
  };

  const save = useMutation({
    mutationFn: () =>
      api.saveLiveConfig({ username: cfgUser.trim(), password: cfgPass.trim() }),
    onSuccess: () => {
      setCfgPass("");
      setCfgUser("");
      setShowForm(false);
      setCfgError("");
      setCfgNotice("Credencial salva. Lendo o estado da placa…");
      onRetry();
      refresh();
    },
    onError: (error) =>
      setCfgError(
        error instanceof Error
          ? error.message
          : "Não consegui salvar. Tente de novo.",
      ),
  });

  const remove = useMutation({
    mutationFn: () => api.deleteLiveConfig({}),
    onSuccess: () => {
      setConfirmDelete(false);
      setCfgNotice("Credencial apagada. Estado ao vivo desligado.");
      refresh();
    },
    onError: (error) =>
      setCfgError(
        error instanceof Error
          ? error.message
          : "Não consegui apagar. Tente de novo.",
      ),
  });

  const submit = () => {
    if (!cfgUser.trim() || !cfgPass) {
      setCfgError("Preencha usuário e senha da credencial somente leitura.");
      return;
    }
    setCfgError("");
    save.mutate();
  };

  const formVisible = isOwner && (!configured || showForm);
  const statusText = !configured
    ? "Desligado: falta a credencial somente leitura."
    : checking && readingStatus === null
      ? "Lendo o estado da placa no MQTTY…"
      : readingStatus === "ok"
        ? availability === "offline"
          ? "Leitura funcionando; a placa consta offline no MQTTY."
          : `Leitura funcionando: última leitura às ${readingCheckedLabel ?? "—"} (há ${readingAgeSeconds ?? 0}s${readingDurationLabel ? `, ${readingDurationLabel}` : ""}). O backend relê a cada poucos segundos, uma conexão por vez e com pausa automática se o MQTTY recusar; se a tela fechar, a próxima consulta de estado relê na hora.`
        : (readingMessage ?? "Lendo o estado da placa no MQTTY…");

  return (
    <section
      aria-label="Estado ao vivo da placa"
      className="mt-8 rounded-3xl border border-[var(--border)] bg-[var(--surface)] px-5 py-5"
    >
      <h2 className="flex items-center gap-2 font-[family-name:var(--font-display)] text-xl font-bold">
        <KeyRound size={20} aria-hidden />
        Estado ao vivo da placa
      </h2>
      <p className="mt-2 text-sm leading-relaxed text-[var(--dim)]">
        Para o aplicativo acompanhar o que você muda direto na placa — volume,
        estação, música — o backend do Espaço lê o estado que a placa
        publica no MQTTY a cada poucos segundos enquanto a tela está aberta; a senha fica só no
        backend, nunca volta para esta tela. No
        painel do MQTTY, a credencial de leitura precisa estar com{" "}
        <strong className="text-[var(--text)]">Access = Read only</strong>{" "}
        (somente leitura). Cole aqui o{" "}
        <strong className="text-[var(--text)]">
          usuário que o painel mostra — ele começa com mq-
        </strong>
        , não é o nome da credencial (amora-leitura) — e a senha dela. Nunca
        cole a credencial da placa nem a de comando: esta aqui só lê, não
        comanda nada. Não mande a senha pelo chat.
      </p>
      <p role="status" className="mt-3 text-sm font-medium">
        {isOwner
          ? statusText
          : configured
            ? "A leitura ao vivo roda no backend do Espaço; aqui aparece o último estado recebido da placa."
            : "Só o dono do rádio pode ligar a leitura ao vivo, colando a credencial somente leitura nesta tela."}
      </p>
      {configured && !showForm && (
        <p className="mt-1 text-sm text-[var(--dim)]">
          Credencial de leitura salva
          {username ? (
            <>
              {" "}
              (usuário <span className="font-medium text-[var(--text)]">{username}</span>)
            </>
          ) : null}
          . A senha não é mostrada de novo.
        </p>
      )}
      {configured && isOwner && !showForm && (
        <button
          type="button"
          onClick={onRetry}
          disabled={checking || retryWaitSeconds > 0}
          className="mt-4 flex h-12 w-full items-center justify-center gap-2 rounded-2xl bg-[var(--face)] font-medium text-[var(--amber)] disabled:opacity-60"
        >
          {checking && (
            <LoaderCircle size={18} className="animate-spin" aria-hidden />
          )}
          {checking
            ? "Lendo a placa…"
            : retryWaitSeconds > 0
              ? `Nova leitura em ${retryWaitSeconds}s`
              : "Ler o estado da placa agora"}
        </button>
      )}

      {formVisible && (
        <form
          className="mt-4 grid gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <div>
            <label htmlFor="live-user" className="text-sm font-medium">
              Usuário da credencial somente leitura
            </label>
            <input
              {...FIELDS.saveLiveConfig.username}
              id="live-user"
              type="text"
              value={cfgUser}
              onChange={(e) => setCfgUser(e.target.value)}
              autoComplete="off"
              autoCapitalize="none"
              placeholder="mq-xxxxxxxxxx"
              className="mt-1 h-12 w-full rounded-2xl border border-[var(--border)] bg-[var(--bg)] px-4 text-base"
            />
          </div>
          <div>
            <label htmlFor="live-pass" className="text-sm font-medium">
              Senha da credencial somente leitura
            </label>
            <input
              {...FIELDS.saveLiveConfig.password}
              id="live-pass"
              type="password"
              value={cfgPass}
              onChange={(e) => setCfgPass(e.target.value)}
              autoComplete="new-password"
              placeholder="Cole a senha aqui"
              className="mt-1 h-12 w-full rounded-2xl border border-[var(--border)] bg-[var(--bg)] px-4 text-base"
            />
          </div>
          <button
            type="submit"
            disabled={save.isPending}
            className="flex h-12 items-center justify-center gap-2 rounded-2xl bg-[var(--face)] font-medium text-[var(--amber)] disabled:opacity-60"
          >
            {save.isPending && (
              <LoaderCircle size={18} className="animate-spin" aria-hidden />
            )}
            Salvar e ligar o estado ao vivo
          </button>
          {configured && (
            <button
              type="button"
              onClick={() => {
                setShowForm(false);
                setCfgPass("");
                setCfgError("");
              }}
              className="h-11 rounded-2xl border border-[var(--border)] font-medium"
            >
              Cancelar troca
            </button>
          )}
        </form>
      )}

      {configured && isOwner && !showForm && (
        <div className="mt-4 grid grid-cols-2 gap-3">
          <button
            type="button"
            onClick={() => {
              setShowForm(true);
              setCfgNotice("");
              setCfgError("");
            }}
            className="h-12 rounded-2xl border border-[var(--border)] bg-[var(--bg)] font-medium"
          >
            Trocar credencial
          </button>
          {confirmDelete ? (
            <button
              type="button"
              onClick={() => remove.mutate()}
              disabled={remove.isPending}
              className="flex h-12 items-center justify-center gap-2 rounded-2xl bg-[var(--danger)] font-medium text-white disabled:opacity-60"
            >
              <Trash2 size={18} aria-hidden />
              Confirmar apagar
            </button>
          ) : (
            <button
              type="button"
              onClick={() => setConfirmDelete(true)}
              className="flex h-12 items-center justify-center gap-2 rounded-2xl border border-[var(--border)] bg-[var(--bg)] font-medium text-[var(--danger)]"
            >
              <Trash2 size={18} aria-hidden />
              Apagar credencial
            </button>
          )}
        </div>
      )}

      {cfgError && (
        <p role="alert" className="mt-3 text-sm text-[var(--danger)]">
          {cfgError}
        </p>
      )}
      {cfgNotice && (
        <p role="status" className="mt-3 text-sm text-[var(--dim)]">
          {cfgNotice}
        </p>
      )}
    </section>
  );
}
