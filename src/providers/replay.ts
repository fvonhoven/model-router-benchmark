// Replay and record clients. A replay file maps a request key to a stored ChatResponse.
// The default key hashes the request; callers can pass a readable keyFor (the benchmark
// uses "<model>|<taskId>" so the fixture file can be authored and reviewed by hand).
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { ChatClient, ChatRequest, ChatResponse } from "../types.ts";

export type ReplayEntry = Omit<ChatResponse, "model"> & { model?: string };

export type ReplayFile = {
  mode: "authored" | "recorded";
  note: string;
  recordedAt: string;
  entries: Record<string, ReplayEntry>;
};

export type KeyFor = (req: ChatRequest) => string;

export const defaultKeyFor: KeyFor = (req) => {
  const h = createHash("sha256")
    .update(JSON.stringify({ system: req.system ?? "", messages: req.messages, tools: req.tools ?? [] }))
    .digest("hex")
    .slice(0, 16);
  return `${req.model}|${h}`;
};

export function loadReplay(path: string): ReplayFile {
  return JSON.parse(readFileSync(path, "utf8")) as ReplayFile;
}

export function saveReplay(path: string, file: ReplayFile): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(file, null, 2) + "\n");
}

export function createReplayClient(file: ReplayFile, keyFor: KeyFor = defaultKeyFor): ChatClient {
  return async (req) => {
    const key = keyFor(req);
    const entry = file.entries[key];
    if (!entry) throw new Error(`replay miss for key "${key}" (${Object.keys(file.entries).length} entries loaded)`);
    return { ...entry, model: entry.model || req.model, toolCalls: entry.toolCalls ?? [] };
  };
}

// Wraps a live client and stores every successful response in `file.entries`.
export function createRecordingClient(inner: ChatClient, file: ReplayFile, keyFor: KeyFor = defaultKeyFor): ChatClient {
  return async (req) => {
    const res = await inner(req);
    file.entries[keyFor(req)] = res;
    return res;
  };
}
