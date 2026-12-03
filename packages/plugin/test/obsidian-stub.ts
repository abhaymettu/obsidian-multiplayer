// Stand-in for the "obsidian" module in node tests (test/hooks.mjs maps it here): just what the tested sources touch.
// Every Notice shown is kept in `notices` (and Notice.shown) for the tests to read.
import { FakeEl } from "./fake-dom.ts";

export class TAbstractFile { path: string; constructor(path: string) { this.path = path; } }
export class TFile extends TAbstractFile { stat = { size: 1, mtime: 0, ctime: 0 }; }
export class TFolder extends TAbstractFile {}
export const notices: string[] = [];
/** every Notice instance, with its timeout and fragment, for tests that read buttons or stickiness */
export const noticeLog: Notice[] = [];
export class Notice {
  static shown: string[] = notices;
  message: string;
  fragment: FakeEl | null;
  timeout: number | undefined;
  hidden = false;
  constructor(message: string | FakeEl, timeout?: number) {
    this.fragment = typeof message === "string" ? null : message;
    this.message = typeof message === "string" ? message : message.textContent;
    this.timeout = timeout; notices.push(this.message); noticeLog.push(this);
  }
  hide(): void { this.hidden = true; }
}
// Obsidian's global createFragment()
(globalThis as unknown as { createFragment?: () => FakeEl }).createFragment ??= () => new FakeEl("fragment");
export class Modal {
  app: unknown; modalEl = new FakeEl(); titleEl = new FakeEl(); contentEl = new FakeEl();
  constructor(app: unknown) { this.app = app; }
  open(): void { (this as unknown as { onOpen(): void }).onOpen(); }
  close(): void { (this as unknown as { onClose(): void }).onClose(); }
}
export class MarkdownView { file: TFile | null = null; editor: unknown = null; }
export const setIcon = (_el: unknown, _icon: string): void => {};
export const Platform = { isMacOS: false, isWin: false, isIosApp: false, isMobile: false, isDesktop: true };
export const normalizePath = (p: string): string => p.replace(/[\\/]+/g, "/").replace(/^\/|\/$/g, "");
export const requestUrl = async (): Promise<never> => { throw new Error("no network in tests"); };
export type App = unknown;
export const editorInfoField = {};
export const editorLivePreviewField = {};
