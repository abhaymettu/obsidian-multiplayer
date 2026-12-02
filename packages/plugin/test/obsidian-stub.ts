// Stand-in for the "obsidian" module in node tests (test/hooks.mjs maps it here): just what src/ports.ts touches.
export class TAbstractFile { path: string; constructor(path: string) { this.path = path; } }
export class TFile extends TAbstractFile { stat = { size: 1, mtime: 0, ctime: 0 }; }
export class TFolder extends TAbstractFile {}
export class Notice { message: string; constructor(message: string) { this.message = message; } }
export const Platform = { isMacOS: false, isWin: false, isIosApp: false, isMobile: false, isDesktop: true };
export const normalizePath = (p: string): string => p.replace(/[\\/]+/g, "/").replace(/^\/|\/$/g, "");
export const requestUrl = async (): Promise<never> => { throw new Error("no network in tests"); };
export type App = unknown;
export const editorInfoField = {};
export const editorLivePreviewField = {};
