// Engine API as BUILD-3 consumes it: SPEC 4.1 types plus the driver-approved additions of 2026-11-29
// (Q1 ShareHandle.files, Q2 ShareHandle.rotate, Q3 EngineOptions.agent/initials). The additions are
// optional here so the code compiles against ports.ts before and after BUILD-1 adds them.
import type * as Core from "@obsidian-mp/core";

export type {
  BoundDoc,
  ClockPort,
  DiskPort,
  DocId,
  EditorPort,
  Engine,
  EngineEvent,
  FileSyncState,
  HttpReq,
  HttpRes,
  KeyPort,
  PresenceIn,
  RandomPort,
  Role,
  Socket,
  StorePort,
  TextDelta,
  TransportPort,
} from "@obsidian-mp/core";

export type ShareHandle = Core.ShareHandle & { files?(): string[]; rotate?(): Promise<void> };
export type EngineOptions = Core.EngineOptions & { agent?: string; initials?: string };
export type PresencePeer = Extract<Core.EngineEvent, { type: "presence" }>["peers"][number];
export type ShareState = Core.ShareHandle["state"];
