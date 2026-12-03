// Obsidian desktop under Playwright. The 1.15.1 AppImage has Electron's node-inspector fuse off, so
// Playwright's _electron.launch cannot attach; we start the real binary with --remote-debugging-port
// and drive its renderer over CDP (chromium.connectOverCDP), which is the same Chromium page.
// On hearth (no X server) Chromium runs with --ozone-platform=headless.
import { type Browser, type CDPSession, type Page, chromium } from "@playwright/test";
import { type ChildProcess, spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const E2E_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const REPO = resolve(E2E_DIR, "..", "..", "..");
// OBMP_PLUGIN_DIR runs a published build (live-prod.spec.ts: the GitHub Release main.js, manifest.json, styles.css).
export const PLUGIN_DIR = process.env.OBMP_PLUGIN_DIR ?? join(REPO, "packages", "plugin");
export const OBSIDIAN_VERSION = "1.15.1";
export const OBSIDIAN_BIN = process.env.OBMP_OBSIDIAN_BIN ?? join(homedir(), ".local/share/obmp/obsidian/squashfs-root/obsidian");
export const ARTIFACTS = process.env.OBMP_ARTIFACTS ?? join(E2E_DIR, "artifacts");
export const VAULT_ROOT = process.env.OBMP_VAULT_ROOT ?? join(ARTIFACTS, "vaults");

export interface VaultSpec {
  name: string;
  files: Record<string, string>;
  theme?: "light" | "dark";
  plugin?: boolean;
  pluginData?: Record<string, unknown>;
  app?: Record<string, unknown>;
}

export interface ObsidianHandle {
  page: Page;
  browser: Browser;
  cdp: CDPSession;
  vault: string;
  proc: ChildProcess;
  close(): Promise<void>;
  setViewport(width: number, height: number, scale: number): Promise<void>;
  setTheme(theme: "light" | "dark"): Promise<void>;
  /** PNG at the emulated device scale (page.screenshot over connectOverCDP keeps CSS pixels) */
  capture(path: string, clip?: { x: number; y: number; width: number; height: number }): Promise<void>;
}

let seq = 0;
const live = new Set<ChildProcess>();
process.on("exit", () => {
  for (const p of live) p.kill("SIGKILL");
});

export function makeVault(spec: VaultSpec): string {
  const dir = join(VAULT_ROOT, `${spec.name}-${process.pid}-${Date.now()}-${seq++}`);
  mkdirSync(join(dir, ".obsidian"), { recursive: true });
  for (const [p, body] of Object.entries(spec.files)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), body);
  }
  const o = join(dir, ".obsidian");
  writeFileSync(join(o, "app.json"), JSON.stringify({ livePreview: true, promptDelete: false, ...(spec.app ?? {}) }));
  writeFileSync(join(o, "appearance.json"), JSON.stringify({ theme: spec.theme === "dark" ? "obsidian" : "moonstone", accentColor: "" }));
  return dir;
}

function waitForDevtools(proc: ChildProcess, timeoutMs: number): Promise<string> {
  return new Promise((res, rej) => {
    let buf = "";
    const t = setTimeout(() => rej(new Error(`Obsidian did not open DevTools in ${timeoutMs} ms:\n${buf.slice(-2000)}`)), timeoutMs);
    const on = (d: Buffer) => {
      buf += d.toString();
      const m = /DevTools listening on (ws:\/\/\S+)/.exec(buf);
      if (m) {
        clearTimeout(t);
        res(m[1]);
      }
    };
    proc.stderr?.on("data", on);
    proc.stdout?.on("data", on);
    proc.on("exit", (code) => {
      clearTimeout(t);
      rej(new Error(`Obsidian exited ${code}:\n${buf.slice(-2000)}`));
    });
  });
}

export async function launchObsidian(spec: VaultSpec): Promise<ObsidianHandle> {
  const vault = makeVault(spec);
  const ud = vault + ".userdata";
  mkdirSync(ud, { recursive: true });
  writeFileSync(join(ud, "obsidian.json"), JSON.stringify({ vaults: { obmpe2e0000000001: { path: vault, ts: Date.now(), open: true } }, updateDisabled: true }));
  const headless = !process.env.DISPLAY || process.env.OBMP_HEADLESS === "1";
  const args = [
    ...(headless ? ["--ozone-platform=headless"] : []),
    "--no-sandbox",
    "--disable-gpu",
    "--disable-renderer-backgrounding",
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    `--user-data-dir=${ud}`,
    "--remote-debugging-port=0",
    "--window-size=1280,800",
  ];
  const proc = spawn(OBSIDIAN_BIN, args, { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ELECTRON_ENABLE_LOGGING: "1" } });
  live.add(proc);
  proc.on("exit", () => live.delete(proc));
  const ws = await waitForDevtools(proc, 60_000);
  const browser = await chromium.connectOverCDP(ws);
  const page = await findAppPage(browser, 60_000);
  const cdp = await page.context().newCDPSession(page);
  // headless ozone windows report a 0 x 0 viewport until metrics are set
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await page.waitForFunction(() => (window as any).app?.workspace?.layoutReady === true, null, { timeout: 60_000 });
  if (spec.plugin !== false) await ensurePlugin(page, vault, spec);
  const h: ObsidianHandle = {
    page,
    browser,
    cdp,
    vault,
    proc,
    async close() {
      try {
        await browser.close();
      } catch {
        /* already gone */
      }
      proc.kill("SIGTERM");
      await new Promise((r) => setTimeout(r, 300));
      if (proc.exitCode == null) proc.kill("SIGKILL");
    },
    async capture(path, clip) {
      const r = await cdp.send("Page.captureScreenshot", { format: "png", ...(clip ? { clip: { ...clip, scale: 1 } } : {}) });
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, Buffer.from(r.data, "base64"));
    },
    async setViewport(width, height, scale) {
      await cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: scale, mobile: false });
      await page.waitForTimeout(150);
    },
    async setTheme(theme) {
      await page.evaluate((t) => {
        const app = (window as any).app;
        const id = t === "dark" ? "obsidian" : "moonstone";
        if (typeof app.changeTheme === "function") app.changeTheme(id);
        else {
          app.vault.setConfig("theme", id);
          app.updateTheme?.();
        }
      }, theme);
      await page.waitForFunction((t) => document.body.classList.contains(t === "dark" ? "theme-dark" : "theme-light"), theme);
    },
  };
  return h;
}

async function findAppPage(browser: Browser, timeoutMs: number): Promise<Page> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    for (const ctx of browser.contexts()) for (const p of ctx.pages()) if (p.url().startsWith("app://obsidian.md")) return p;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("no app://obsidian.md page");
}

/**
 * Install and enable the plugin after the vault is open. A plugins folder present at first open makes
 * Obsidian show its trust prompt, and after that prompt no modal opens in a headless window; copying
 * the plugin in afterwards and enabling it through app.plugins avoids the prompt entirely.
 */
async function ensurePlugin(page: Page, vault: string, spec: VaultSpec): Promise<void> {
  const pd = join(vault, ".obsidian", "plugins", "multiplayer");
  mkdirSync(pd, { recursive: true });
  for (const f of ["main.js", "manifest.json", "styles.css"]) {
    if (!existsSync(join(PLUGIN_DIR, f))) throw new Error(`plugin not built: ${f} (run pnpm --filter @obsidian-mp/plugin build)`);
    cpSync(join(PLUGIN_DIR, f), join(pd, f));
  }
  if (spec.pluginData) writeFileSync(join(pd, "data.json"), JSON.stringify(spec.pluginData));
  await page.evaluate(async () => {
    const pl = (window as any).app.plugins;
    if (!pl.isEnabled?.()) await pl.setEnable(true);
    await pl.loadManifests();
    if (!pl.plugins["multiplayer"]) await pl.enablePluginAndSave("multiplayer");
  });
  await page.waitForFunction(() => !!(window as any).app.plugins.plugins["multiplayer"]?.ctrl, null, { timeout: 20_000 });
  if (await page.locator(".modal-container").count()) throw new Error("unexpected modal after enabling the plugin");
}

export async function openFile(page: Page, path: string): Promise<void> {
  await page.evaluate(async (p) => {
    const app = (window as any).app;
    const f = app.vault.getAbstractFileByPath(p);
    await app.workspace.getLeaf(false).openFile(f);
  }, path);
  await page.waitForSelector(".workspace-leaf.mod-active .cm-content");
}

export function readVaultFile(vault: string, path: string): string {
  return readFileSync(join(vault, path), "utf8");
}
