// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - The cached Python worker uses framed stdin and interruptible IPC like the native speech worker.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import type { EnvironmentSpeechModel } from "@t3tools/contracts";
import type { loadNativeSpeechModel } from "./native.ts";

const SAMPLE_RATE = 16_000;
const MAX_SAMPLES = 20 * SAMPLE_RATE;
const modes = ["Kaomoji", "Emphasis", "Plain"] as const;
type Mode = (typeof modes)[number];

export function manaInstalled(directory: string) {
  if (
    !directory ||
    !NodePath.isAbsolute(directory) ||
    !NodeFS.existsSync(NodePath.join(directory, "mac_worker.py")) ||
    !NodeFS.existsSync(NodePath.join(directory, ".venv/bin/python")) ||
    !NodeFS.existsSync(NodePath.join(directory, "models/qwen.gguf"))
  )
    return false;
  return true;
}

export function manaModels(directory: string | undefined) {
  if (!directory) return [];
  return modes.map((mode) => ({
    directory,
    mode,
    id: "mana/" + mode.toLowerCase(),
    name: "Mana · " + mode,
    description: "Whisper Small.en · ProWhistress · ≤ 20 s",
    size: 1_733_202_941,
    languages: ["en"],
    supportsStreaming: false,
    supportsTranslation: false,
    supportsLanguageDetection: false,
    accuracy: 0,
    speed: 0,
    recommended: false,
  }));
}

export type ManaModel = ReturnType<typeof manaModels>[number];

export function listManaModel(
  { directory: _directory, mode: _mode, ...model }: ManaModel,
  selectedId: string,
  installed: boolean,
  managed: boolean,
  downloaded: number | undefined,
): EnvironmentSpeechModel {
  return {
    ...model,
    state: downloaded !== undefined ? "downloading" : installed ? "installed" : "downloadable",
    ...(downloaded !== undefined ? { downloaded: Math.min(downloaded, model.size) } : {}),
    active: installed && model.id === selectedId,
    externallyManaged: !managed || _mode !== "Kaomoji",
  };
}

export function manaText(reply: unknown, mode: Mode) {
  if (!reply || typeof reply !== "object") throw new Error("Invalid Mana response.");
  if ("problem" in reply && typeof reply.problem === "string") throw new Error(reply.problem);
  if (
    !(
      "raw" in reply &&
      typeof reply.raw === "string" &&
      "emphasis" in reply &&
      typeof reply.emphasis === "string"
    )
  )
    throw new Error("Invalid Mana transcript.");
  if (mode === "Plain") return reply.raw;
  if (
    mode === "Kaomoji" &&
    reply.emphasis.trim() &&
    "face" in reply &&
    typeof reply.face === "string" &&
    reply.face
  )
    return reply.emphasis.trimEnd() + " " + reply.face;
  return reply.emphasis;
}

export function manaFrame(chunks: readonly Float32Array[]) {
  const samples = chunks.reduce((total, chunk) => total + chunk.length, 0);
  if (samples > MAX_SAMPLES) throw new Error("Mana accepts up to 20 seconds of audio.");
  const frame = Buffer.allocUnsafe(8 + samples * Float32Array.BYTES_PER_ELEMENT);
  frame.writeUInt32LE(frame.length - 4, 0);
  frame.writeUInt32LE(SAMPLE_RATE, 4);
  let offset = 8;
  for (const chunk of chunks) {
    frame.set(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength), offset);
    offset += chunk.byteLength;
  }
  return frame;
}

export async function loadManaModel(
  { directory, mode }: ManaModel,
  signal: AbortSignal,
): Promise<Awaited<ReturnType<typeof loadNativeSpeechModel>>> {
  const child = NodeChildProcess.spawn(
    NodePath.join(directory, ".venv/bin/python"),
    ["-u", "mac_worker.py"],
    {
      cwd: directory,
      stdio: ["pipe", "pipe", "inherit"],
    },
  );
  const exited = new Promise<void>((resolve) => child.once("close", () => resolve()));
  const lines = NodeReadline.createInterface({ input: child.stdout });
  let pending: PromiseWithResolvers<unknown> | undefined = Promise.withResolvers();
  let failure: Error | undefined;
  const stop = (error: Error) => {
    if (failure) return;
    failure = error;
    pending?.reject(error);
    child.kill();
  };
  const abort = () => stop(new Error("Mana worker stopped."));
  child.on("error", stop);
  child.stdin.on("error", stop);
  child.on("close", () =>
    stop(new Error("Mana exited. Check the Python environment and run fetch.py.")),
  );
  lines.on("line", (line) => {
    if (!pending) return;
    try {
      const reply: unknown = JSON.parse(line);
      pending.resolve(reply);
      pending = undefined;
    } catch {
      stop(new Error("Invalid Mana response."));
    }
  });
  const wait = async (result: Promise<unknown>) => {
    const timeout = setTimeout(() => stop(new Error("Mana worker timed out.")), 120_000);
    try {
      return await result;
    } finally {
      clearTimeout(timeout);
    }
  };
  signal.addEventListener("abort", abort, { once: true });
  try {
    const ready = await wait(pending.promise);
    if (!ready || typeof ready !== "object" || !("ready" in ready) || ready.ready !== true)
      throw new Error("Mana failed to initialize.");
  } catch (error) {
    abort();
    throw error;
  } finally {
    signal.removeEventListener("abort", abort);
  }

  const send = async (audio: readonly Float32Array[]) => {
    if (failure) throw failure;
    if (pending) throw new Error("Mana worker busy.");
    const frame = manaFrame(audio);
    pending = Promise.withResolvers();
    child.stdin.write(frame);
    return { text: manaText(await wait(pending.promise), mode) };
  };
  let chunks: Float32Array[] = [];
  let length = 0;
  const reset = async () => {
    if (pending || failure) throw failure ?? new Error("Mana is transcribing.");
    chunks = [];
    length = 0;
  };
  return {
    backend: "mana",
    languages: ["en"],
    supportsStreaming: false,
    supportsLongForm: false,
    supportsTranslation: false,
    supportsVocabulary: false,
    transcribe: (pcm) => send([pcm]),
    begin: reset,
    reset,
    feed: async (pcm) => {
      length += pcm.length;
      if (length > MAX_SAMPLES) throw new Error("Mana accepts up to 20 seconds of audio.");
      chunks.push(pcm);
      return { revision: chunks.length, text: null };
    },
    finish: async () => {
      const audio = chunks;
      await reset();
      return (await send(audio)).text;
    },
    dispose: async () => {
      abort();
      await exited;
    },
  };
}
