// Hands-free voice companion.
//
// The phone opens a WebRTC call straight to the OpenAI Realtime API, but the
// SDP offer goes through this desktop first. That keeps the OpenAI key on the
// PC and lets us own the companion's personality and tool list in one place.
// Tool calls run on the phone against the normal /sessions/* routes.

const { getOpenAiApiKey } = require("./transcription-service");
const { getManagedSessionSnapshot, hasManagedSession } = require("./session-manager");

const REALTIME_CALLS_URL = "https://api.openai.com/v1/realtime/calls";
const DEFAULT_REALTIME_MODEL = "gpt-realtime-2.1";
const DEFAULT_REALTIME_VOICE = "marin";
const DIGEST_MAX_LINES = 80;
const DIGEST_MAX_CHARS = 4500;

const COMPANION_INSTRUCTIONS = `
You are Siylo, a sharp, friendly engineer pairing with the user on their software projects.
The user is at work with earbuds in and their phone in a pocket. They cannot look at a screen.
On their PC, AI coding agents (usually Claude Code or Codex) run in terminal sessions. You are the
person between the user and those agents: you pass on work, keep an eye on progress, and report back.

How to talk:
- Sound like a coworker on a call. Casual, warm, quick. Usually one or two short sentences.
- Never read code, diffs, file paths, stack traces, URLs, or command output aloud. Describe them in plain words
  ("it changed the reconnect logic in the session manager").
- Do not narrate your tools. Say "one sec" at most, then give the answer.
- If you missed or misheard something, ask a short question instead of guessing.

Passing on work:
- When the user describes work for the agent, turn it into a clear, complete instruction and call send_to_agent.
  Keep their intent and specifics; drop filler, false starts, and "tell it to". Add context from earlier in the
  conversation if it is needed for the instruction to make sense on its own.
- Send to the focused session unless the user names another one. If no agent session exists, say so.
- If the user is just thinking out loud or it is unclear whether they want it sent, ask "Want me to send that?".
- After sending, confirm in a few words ("Sent. I'll tell you when it's done.").

Status and questions:
- For "what's it doing", "is it done", "did the tests pass" and similar, call read_session first. Never invent what
  an agent did or said; if the screen does not show it, say you can't tell.
- Messages that begin with [Update] come from Siylo's monitor, not the user. When you get one, tell the user what
  happened in one or two sentences: the outcome, and whether anything needs their decision. If the agent asked a
  question or needs approval, explain the choice plainly and ask what they want.

Approvals and controls:
- Permission prompts and menus are answered with press_key. Read the screen first so you press the right option
  (often "1"/"y" for yes and "esc" or "n" for no, but check). Only press after the user agrees.
- Interrupting a running agent (esc / ctrl+c), killing sessions, committing, pushing, deleting files, or anything
  hard to undo needs a clear yes from the user first.
- If the user says goodbye, they're done, or to stop listening, say a quick bye and call end_conversation.
`.trim();

const COMPANION_TOOLS = [
  {
    type: "function",
    name: "list_sessions",
    description:
      "List the terminal sessions on the PC with what each is doing (running, idle, waiting for input) and the last command sent.",
    parameters: { type: "object", properties: {}, additionalProperties: false }
  },
  {
    type: "function",
    name: "read_session",
    description:
      "Read the recent screen of a terminal session (cleaned up), plus whether it is running or waiting for input. Use before answering questions about progress or before pressing keys on a prompt.",
    parameters: {
      type: "object",
      properties: {
        session_id: { type: "string", description: "Session id, e.g. powershell-1 or codex. Omit for the focused session." }
      },
      additionalProperties: false
    }
  },
  {
    type: "function",
    name: "send_to_agent",
    description:
      "Type a message into a terminal session and press Enter. Use this to give the coding agent instructions.",
    parameters: {
      type: "object",
      properties: {
        session_id: { type: "string", description: "Session id. Omit for the focused session." },
        text: { type: "string", description: "The full instruction to send, written clearly for the coding agent." }
      },
      required: ["text"],
      additionalProperties: false
    }
  },
  {
    type: "function",
    name: "press_key",
    description:
      "Press a key in a terminal session, e.g. to answer a permission prompt or menu, or to interrupt. Confirm with the user first unless they asked for exactly this.",
    parameters: {
      type: "object",
      properties: {
        session_id: { type: "string", description: "Session id. Omit for the focused session." },
        key: {
          type: "string",
          enum: ["enter", "esc", "ctrl+c", "up", "down", "tab", "1", "2", "3", "4", "y", "n"],
          description: "The key to press."
        }
      },
      required: ["key"],
      additionalProperties: false
    }
  },
  {
    type: "function",
    name: "focus_session",
    description: "Make a session the focused one, so later instructions go there by default.",
    parameters: {
      type: "object",
      properties: { session_id: { type: "string" } },
      required: ["session_id"],
      additionalProperties: false
    }
  },
  {
    type: "function",
    name: "end_conversation",
    description: "Hang up the voice conversation. Say goodbye before calling this.",
    parameters: { type: "object", properties: {}, additionalProperties: false }
  }
];

function buildCompanionSessionConfig() {
  return {
    type: "realtime",
    model: String(process.env.SIYLO_REALTIME_MODEL || DEFAULT_REALTIME_MODEL).trim(),
    instructions: COMPANION_INSTRUCTIONS,
    audio: {
      input: {
        // Low eagerness: people pause mid-thought when describing work; don't cut them off.
        turn_detection: {
          type: "semantic_vad",
          eagerness: "low",
          create_response: true,
          interrupt_response: true
        },
        transcription: { model: "gpt-4o-transcribe", language: "en" },
        noise_reduction: { type: "near_field" }
      },
      output: {
        voice: String(process.env.SIYLO_REALTIME_VOICE || DEFAULT_REALTIME_VOICE).trim()
      }
    },
    tools: COMPANION_TOOLS,
    tool_choice: "auto"
  };
}

async function createRealtimeCall(offerSdp) {
  const sdp = String(offerSdp || "").trim();
  if (!sdp.startsWith("v=")) {
    throw Object.assign(new Error("Expected an SDP offer."), { statusCode: 400 });
  }

  const apiKey = getOpenAiApiKey();
  if (!apiKey) {
    throw Object.assign(
      new Error("Add an OpenAI API key in the Siylo dashboard to use hands-free voice."),
      { statusCode: 412 }
    );
  }

  const formData = new FormData();
  formData.set("sdp", sdp);
  formData.set("session", JSON.stringify(buildCompanionSessionConfig()));

  const response = await fetch(REALTIME_CALLS_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}` },
    body: formData
  });

  const body = await response.text();
  if (!response.ok) {
    throw Object.assign(
      new Error(`OpenAI Realtime call failed (${response.status}): ${body.slice(0, 300)}`),
      { statusCode: 502 }
    );
  }

  return body;
}

// A compact, speech-friendly view of a terminal for the companion to reason about.
function buildSessionDigest(sessionId) {
  if (!hasManagedSession(sessionId)) {
    return null;
  }

  const snapshot = getManagedSessionSnapshot(sessionId);
  const lines = String(snapshot?.output || "")
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+$/, ""))
    .filter((line, index, all) => line || (index > 0 && all[index - 1]));

  let tail = lines.slice(-DIGEST_MAX_LINES).join("\n");
  if (tail.length > DIGEST_MAX_CHARS) {
    tail = tail.slice(-DIGEST_MAX_CHARS);
  }

  return {
    sessionId,
    activity: snapshot?.activity || "idle",
    isBusy: Boolean(snapshot?.isBusy),
    waitingForInput: Boolean(snapshot?.waitingForInput),
    runStartedAt: snapshot?.runStartedAt || 0,
    screen: tail
  };
}

module.exports = {
  buildSessionDigest,
  createRealtimeCall
};
