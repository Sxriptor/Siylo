// Hands-free voice companion (client side).
//
// Opens a WebRTC call to the OpenAI Realtime API through the Siylo desktop
// (/realtime/call), runs the companion's tool calls against the /sessions/*
// routes, and feeds it [Update] messages when a terminal finishes, needs input,
// or has been running a while. Kept free of React and page state so the same
// class can later run inside the native app with react-native-webrtc.

export type CompanionState = "idle" | "connecting" | "listening" | "thinking" | "speaking" | "error";

export type CompanionLogEntry = {
  role: "user" | "assistant" | "system";
  text: string;
  at: number;
};

export type VoiceCompanionOptions = {
  apiBase: string;
  getFocusedSessionId: () => string;
  onFocusSession?: (sessionId: string) => void;
  onStateChange?: (state: CompanionState, detail?: string) => void;
  onLog?: (entry: CompanionLogEntry) => void;
  /** How often to give a spoken check-in on a long-running task. 0 turns check-ins off. */
  checkInIntervalMs?: number;
};

type SessionStatusEntry = {
  id: string;
  shell?: string;
  activity?: string;
  isBusy?: boolean;
  lastCommand?: string;
  runStartedAt?: number;
  waitingForInput?: boolean;
};

type SessionEvent = {
  sessionId: string;
  kind: string;
  durationMs?: number;
  command?: string;
  summary?: string;
  seq: number;
};

type RealtimeServerEvent = {
  type: string;
  [key: string]: unknown;
};

type FunctionCallItem = {
  type: "function_call";
  name: string;
  call_id: string;
  arguments: string;
};

const STATUS_POLL_MS = 3000;
const MIN_FINISHED_UPDATE_MS = 8000;
const DEFAULT_CHECK_IN_MS = 150000;
const HANGUP_FALLBACK_MS = 7000;

export class VoiceCompanion {
  private options: VoiceCompanionOptions;
  private pc: RTCPeerConnection | null = null;
  private channel: RTCDataChannel | null = null;
  private micStream: MediaStream | null = null;
  private audioEl: HTMLAudioElement | null = null;
  private state: CompanionState = "idle";
  private responseActive = false;
  private userSpeaking = false;
  private assistantAudioPlaying = false;
  private pendingUpdates: string[] = [];
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private eventSeq: number | null = null;
  private watchedSessions = new Map<string, number>(); // sessionId -> last check-in time
  private hangupRequested = false;
  private hangupTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private wakeLock: { release: () => Promise<void> } | null = null;

  constructor(options: VoiceCompanionOptions) {
    this.options = options;
  }

  get currentState() {
    return this.state;
  }

  get isActive() {
    return this.state !== "idle" && this.state !== "error";
  }

  async start() {
    if (this.pc) {
      return;
    }

    this.stopped = false;
    this.hangupRequested = false;
    this.setState("connecting");
    // Keep the screen on for the whole call: if the phone auto-locks, the
    // browser cuts the mic. Requested here, inside the user's tap.
    void this.acquireWakeLock();
    document.addEventListener("visibilitychange", this.handleVisibilityChange);

    try {
      this.micStream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true }
      });

      const pc = new RTCPeerConnection();
      this.pc = pc;

      const audioEl = document.createElement("audio");
      audioEl.autoplay = true;
      audioEl.setAttribute("playsinline", "true");
      this.audioEl = audioEl;
      pc.ontrack = (event) => {
        audioEl.srcObject = event.streams[0] || new MediaStream([event.track]);
        void audioEl.play().catch(() => {});
      };

      for (const track of this.micStream.getAudioTracks()) {
        pc.addTrack(track, this.micStream);
      }

      const channel = pc.createDataChannel("oai-events");
      this.channel = channel;
      channel.onopen = () => void this.handleChannelOpen();
      channel.onmessage = (message) => this.handleServerEvent(message.data);

      pc.onconnectionstatechange = () => {
        if (pc.connectionState === "failed" || pc.connectionState === "disconnected") {
          this.fail("Voice connection dropped.");
        }
      };

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);

      const response = await fetch(`${this.options.apiBase}/realtime/call`, {
        method: "POST",
        headers: { "Content-Type": "application/sdp" },
        body: offer.sdp || ""
      });
      const answer = await response.text();
      if (!response.ok) {
        throw new Error(readErrorMessage(answer) || `Voice call failed (${response.status}).`);
      }
      if (this.stopped) {
        return;
      }

      await pc.setRemoteDescription({ type: "answer", sdp: answer });
    } catch (error) {
      this.fail(error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  stop() {
    this.stopped = true;
    this.clearTimers();
    document.removeEventListener("visibilitychange", this.handleVisibilityChange);
    void this.releaseWakeLock();
    try {
      this.channel?.close();
    } catch {
      // already closed
    }
    try {
      this.pc?.close();
    } catch {
      // already closed
    }
    for (const track of this.micStream?.getTracks() ?? []) {
      track.stop();
    }
    if (this.audioEl) {
      this.audioEl.srcObject = null;
    }

    this.pc = null;
    this.channel = null;
    this.micStream = null;
    this.audioEl = null;
    this.responseActive = false;
    this.userSpeaking = false;
    this.assistantAudioPlaying = false;
    this.pendingUpdates = [];
    this.watchedSessions.clear();
    this.eventSeq = null;
    if (this.state !== "error") {
      this.setState("idle");
    }
  }

  /** Mute or unmute the mic without hanging up. */
  setMicMuted(muted: boolean) {
    for (const track of this.micStream?.getAudioTracks() ?? []) {
      track.enabled = !muted;
    }
  }

  // The browser drops the wake lock whenever the page is hidden; take it back on return.
  private handleVisibilityChange = () => {
    if (document.visibilityState === "visible" && !this.stopped && this.pc) {
      void this.acquireWakeLock();
    }
  };

  private async acquireWakeLock() {
    const wakeLockApi = (navigator as Navigator & {
      wakeLock?: { request: (type: "screen") => Promise<{ release: () => Promise<void> }> };
    }).wakeLock;
    if (!wakeLockApi || this.wakeLock) {
      return;
    }
    try {
      const lock = await wakeLockApi.request("screen");
      if (this.stopped) {
        void lock.release().catch(() => {});
        return;
      }
      this.wakeLock = lock;
      (lock as unknown as EventTarget).addEventListener?.("release", () => {
        if (this.wakeLock === lock) this.wakeLock = null;
      });
    } catch {
      // Not supported or refused (e.g. low battery mode). The call still works.
    }
  }

  private async releaseWakeLock() {
    const lock = this.wakeLock;
    this.wakeLock = null;
    await lock?.release().catch(() => {});
  }

  private async handleChannelOpen() {
    this.setState("listening");
    const sessions = await this.fetchSessions().catch(() => [] as SessionStatusEntry[]);
    const focused = this.options.getFocusedSessionId();
    this.sendEvent({
      type: "conversation.item.create",
      item: {
        type: "message",
        role: "system",
        content: [
          {
            type: "input_text",
            text: `Current terminal sessions: ${describeSessions(sessions)}. Focused session: ${focused || "none"}.`
          }
        ]
      }
    });
    this.sendEvent({
      type: "response.create",
      response: {
        instructions:
          "Greet the user in a few words so they know you're listening. If a session is running or waiting for input, mention it in one short sentence."
      }
    });

    this.startPolling();
  }

  private handleServerEvent(raw: unknown) {
    let event: RealtimeServerEvent;
    try {
      event = JSON.parse(String(raw));
    } catch {
      return;
    }

    switch (event.type) {
      case "input_audio_buffer.speech_started":
        this.userSpeaking = true;
        this.setState("listening");
        break;
      case "input_audio_buffer.speech_stopped":
        this.userSpeaking = false;
        this.setState("thinking");
        break;
      case "response.created":
        this.responseActive = true;
        break;
      case "output_audio_buffer.started":
        this.assistantAudioPlaying = true;
        this.setState("speaking");
        break;
      case "output_audio_buffer.stopped":
      case "output_audio_buffer.cleared":
        this.assistantAudioPlaying = false;
        if (this.hangupRequested) {
          this.stop();
          return;
        }
        if (!this.responseActive) {
          this.setState("listening");
        }
        this.flushUpdates();
        break;
      case "conversation.item.input_audio_transcription.completed": {
        const text = String(event.transcript || "").trim();
        if (text) {
          this.log("user", text);
        }
        break;
      }
      case "response.output_audio_transcript.done": {
        const text = String(event.transcript || "").trim();
        if (text) {
          this.log("assistant", text);
        }
        break;
      }
      case "response.done":
        this.responseActive = false;
        void this.handleResponseDone(event);
        break;
      case "error": {
        const detail = (event.error as { message?: string } | undefined)?.message || "Voice service error.";
        // Cancelling when nothing is playing is harmless; don't surface it.
        if (!/no active response/i.test(detail)) {
          this.log("system", detail);
        }
        break;
      }
      default:
        break;
    }
  }

  private async handleResponseDone(event: RealtimeServerEvent) {
    const response = event.response as { output?: Array<{ type: string }> } | undefined;
    const calls = (response?.output || []).filter(
      (item): item is FunctionCallItem => item.type === "function_call"
    );

    if (!calls.length) {
      if (!this.assistantAudioPlaying && !this.userSpeaking) {
        this.setState("listening");
      }
      if (this.hangupRequested && !this.assistantAudioPlaying) {
        this.stop();
        return;
      }
      this.flushUpdates();
      return;
    }

    this.setState("thinking");
    let needsFollowUp = false;
    for (const call of calls) {
      const output = await this.runTool(call.name, safeParseJson(call.arguments));
      this.sendEvent({
        type: "conversation.item.create",
        item: { type: "function_call_output", call_id: call.call_id, output: JSON.stringify(output) }
      });
      if (call.name !== "end_conversation") {
        needsFollowUp = true;
      }
    }

    if (needsFollowUp && !this.stopped) {
      this.sendEvent({ type: "response.create" });
    }
  }

  private async runTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    const sessionId = String(args.session_id || "").trim().toLowerCase() || this.options.getFocusedSessionId();

    try {
      switch (name) {
        case "list_sessions": {
          const sessions = await this.fetchSessions();
          return { sessions, focused: this.options.getFocusedSessionId() };
        }
        case "read_session": {
          if (!sessionId) return { error: "No session is focused." };
          return await this.getJson(`/sessions/${encodeURIComponent(sessionId)}/digest`);
        }
        case "send_to_agent": {
          if (!sessionId) return { error: "No session is focused. Ask the user which session to use." };
          const text = String(args.text || "").trim();
          if (!text) return { error: "Nothing to send." };
          await this.postJson(`/sessions/${encodeURIComponent(sessionId)}/input`, { text });
          this.watchedSessions.set(sessionId, Date.now());
          this.log("system", `Sent to ${sessionId}: ${text}`);
          return { ok: true, sessionId };
        }
        case "press_key": {
          if (!sessionId) return { error: "No session is focused." };
          const key = String(args.key || "").trim();
          await this.postJson(`/sessions/${encodeURIComponent(sessionId)}/input`, { key });
          this.watchedSessions.set(sessionId, Date.now());
          this.log("system", `Pressed ${key} in ${sessionId}`);
          await delay(700);
          return { ok: true, ...(await this.getJson(`/sessions/${encodeURIComponent(sessionId)}/digest`)) };
        }
        case "focus_session": {
          if (!sessionId) return { error: "Which session?" };
          this.options.onFocusSession?.(sessionId);
          return { ok: true, focused: sessionId };
        }
        case "end_conversation": {
          this.hangupRequested = true;
          // If the goodbye already finished (or never played), hang up shortly regardless.
          this.hangupTimer = setTimeout(() => this.stop(), HANGUP_FALLBACK_MS);
          return { ok: true };
        }
        default:
          return { error: `Unknown tool: ${name}` };
      }
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }

  // --- Proactive updates -----------------------------------------------------

  private startPolling() {
    this.clearPoll();
    void this.pollStatus();
    this.pollTimer = setInterval(() => void this.pollStatus(), STATUS_POLL_MS);
  }

  private async pollStatus() {
    if (this.stopped) return;

    let payload: { sessions?: SessionStatusEntry[]; events?: SessionEvent[]; seq?: number };
    try {
      const since = this.eventSeq ?? 0;
      payload = await this.getJson(`/sessions/status?since=${since}&observer=1`);
    } catch {
      return;
    }

    // First poll only establishes where "now" is; don't replay old events.
    if (this.eventSeq === null) {
      this.eventSeq = Number(payload.seq || 0);
      return;
    }
    this.eventSeq = Number(payload.seq || this.eventSeq);

    for (const event of payload.events || []) {
      await this.handleSessionEvent(event);
    }

    const checkInMs = this.options.checkInIntervalMs ?? DEFAULT_CHECK_IN_MS;
    if (checkInMs > 0) {
      const now = Date.now();
      for (const session of payload.sessions || []) {
        const lastCheckIn = this.watchedSessions.get(session.id);
        if (lastCheckIn === undefined || !session.isBusy || session.waitingForInput) continue;
        if (now - lastCheckIn < checkInMs) continue;
        this.watchedSessions.set(session.id, now);
        const digest = await this.getJson(`/sessions/${encodeURIComponent(session.id)}/digest`).catch(() => null);
        this.queueUpdate(
          `[Update] ${session.id} is still working (${formatDuration(now - (session.runStartedAt || now))} so far). ` +
            `Give a one-sentence progress check based on its screen. Don't ask a question unless it needs one.\n` +
            `Screen:\n${(digest as { screen?: string } | null)?.screen || "(unavailable)"}`
        );
      }
    }
  }

  private async handleSessionEvent(event: SessionEvent) {
    const sessionId = event.sessionId;
    const watched = this.watchedSessions.has(sessionId);

    if (event.kind === "finished" || event.kind === "stopped") {
      // Quick commands nobody asked the companion about aren't worth talking over.
      if (!watched && Number(event.durationMs || 0) < MIN_FINISHED_UPDATE_MS) return;
    } else if (event.kind !== "input" && event.kind !== "exited") {
      return;
    }

    if (event.kind === "finished" || event.kind === "stopped" || event.kind === "exited") {
      this.watchedSessions.delete(sessionId);
    }

    const digest = await this.getJson(`/sessions/${encodeURIComponent(sessionId)}/digest`).catch(() => null);
    const what =
      event.kind === "input"
        ? "is waiting for the user's input or approval"
        : event.kind === "exited"
          ? "closed"
          : event.kind === "stopped"
            ? "was interrupted"
            : `finished (took ${formatDuration(Number(event.durationMs || 0))})`;
    this.queueUpdate(
      `[Update] ${sessionId} ${what}.` +
        (event.command ? ` The last thing sent to it was: "${event.command}".` : "") +
        `\nScreen:\n${(digest as { screen?: string } | null)?.screen || event.summary || "(unavailable)"}`
    );
  }

  private queueUpdate(text: string) {
    this.pendingUpdates.push(text);
    this.flushUpdates();
  }

  // Updates wait until nobody is talking, then go out together as one turn.
  private flushUpdates() {
    if (
      !this.pendingUpdates.length ||
      this.stopped ||
      this.hangupRequested ||
      this.responseActive ||
      this.userSpeaking ||
      this.assistantAudioPlaying ||
      this.channel?.readyState !== "open"
    ) {
      return;
    }

    const updates = this.pendingUpdates.splice(0);
    for (const text of updates) {
      this.sendEvent({
        type: "conversation.item.create",
        item: { type: "message", role: "system", content: [{ type: "input_text", text }] }
      });
    }
    this.responseActive = true;
    this.sendEvent({ type: "response.create" });
  }

  // --- Plumbing ---------------------------------------------------------------

  private sendEvent(event: Record<string, unknown>) {
    if (this.channel?.readyState === "open") {
      this.channel.send(JSON.stringify(event));
    }
  }

  private async fetchSessions(): Promise<SessionStatusEntry[]> {
    const payload = await this.getJson<{ sessions?: SessionStatusEntry[] }>(`/sessions/status?observer=1`);
    return (payload.sessions || []).map((session) => ({
      id: session.id,
      shell: session.shell,
      activity: session.waitingForInput ? "waiting for input" : session.activity,
      lastCommand: session.lastCommand
    }));
  }

  private async getJson<T = Record<string, unknown>>(path: string): Promise<T> {
    const response = await fetch(`${this.options.apiBase}${path}`, { cache: "no-store" });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error((payload as { error?: string }).error || `Request failed (${response.status}).`);
    }
    return payload as T;
  }

  private async postJson(path: string, body: unknown) {
    const response = await fetch(`${this.options.apiBase}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || (payload as { status?: string }).status === "error") {
      throw new Error((payload as { error?: string }).error || `Request failed (${response.status}).`);
    }
    return payload;
  }

  private setState(state: CompanionState, detail?: string) {
    if (this.state === state && !detail) return;
    this.state = state;
    this.options.onStateChange?.(state, detail);
  }

  private fail(message: string) {
    this.log("system", message);
    this.stop();
    this.setState("error", message);
  }

  private log(role: CompanionLogEntry["role"], text: string) {
    this.options.onLog?.({ role, text, at: Date.now() });
  }

  private clearPoll() {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private clearTimers() {
    this.clearPoll();
    if (this.hangupTimer) {
      clearTimeout(this.hangupTimer);
      this.hangupTimer = null;
    }
  }
}

function describeSessions(sessions: SessionStatusEntry[]) {
  if (!sessions.length) return "none open";
  return sessions
    .map((session) => `${session.id} (${session.activity || "idle"}${session.lastCommand ? `, last: "${session.lastCommand.slice(0, 80)}"` : ""})`)
    .join("; ");
}

function safeParseJson(value: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value || "{}");
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function readErrorMessage(body: string) {
  try {
    return String(JSON.parse(body).error || "");
  } catch {
    return body.slice(0, 200);
  }
}

function formatDuration(ms: number) {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds} seconds`;
  const minutes = Math.round(seconds / 60);
  return minutes === 1 ? "1 minute" : `${minutes} minutes`;
}

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
