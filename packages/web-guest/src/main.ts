// Web Guest bootstrap (SPEC 9, 5.13). The fragment was taken into closure scope by /boot.js before
// anything else ran. The link never reaches localStorage, cookies or IndexedDB; the tab-scoped session (src/session.ts)
// keeps the opened link in this tab's sessionStorage so a reload returns the same person. localStorage holds only the
// light or dark choice (obmp-theme).
import "./obsidian-dom";   // before any shared UI code runs
import "./guest.css";
import "../../plugin/src/shared/presence.css";
import { startGuest } from "./app";

declare global {
  interface Window {
    __obmpTake?: () => string;
  }
}

function takeFragment(): string {
  const take = window.__obmpTake;
  if (typeof take === "function") return take();
  // boot.js missing (should not happen): scrub here before any render or request
  const h = location.hash.slice(1);
  if (h) history.replaceState(null, "", location.pathname + location.search);
  return h;
}

const fragment = takeFragment();
startGuest(activeDocument.getElementById("app")!, fragment);
