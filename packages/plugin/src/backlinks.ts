// 01 V4b: after a remote rename (Vault.rename, no modal), rewrite links that point into the share from
// notes outside it. Follows the user's "Always update internal links" choice; otherwise asks once per
// session with a non-modal notice (KILL-08: zero modal dialogs).
import { type App, type LinkCache, Notice, TFile } from "obsidian";
import type { BacklinkHook } from "./ports";

interface Pending {
  src: string;
  links: Array<{ start: number; end: number; original: string; embed: boolean; subpath: string; alias?: string }>;
}

export class BacklinkRewriter implements BacklinkHook {
  private answer: boolean | null = null;
  private asking = false;
  private queue: Array<{ ctx: Pending[]; to: string }> = [];

  constructor(
    readonly app: App,
    readonly roots: () => string[],
  ) {}

  private inShare(path: string): boolean {
    return this.roots().some((r) => path === r || path.startsWith(r + "/"));
  }

  beforeRename(from: string): Pending[] {
    const mc = this.app.metadataCache;
    const out: Pending[] = [];
    for (const [src, targets] of Object.entries(mc.resolvedLinks)) {
      if (!targets[from] || this.inShare(src)) continue;
      const cache = mc.getCache(src);
      if (!cache) continue;
      const links: Pending["links"] = [];
      const scan = (arr: LinkCache[] | undefined, embed: boolean) => {
        for (const l of arr ?? []) {
          const [linkpath, ...rest] = l.link.split("#");
          const dest = mc.getFirstLinkpathDest(linkpath, src);
          if (dest?.path !== from) continue;
          const alias = l.displayText && l.displayText !== l.link && l.original.includes("|") ? l.displayText : undefined;
          links.push({ start: l.position.start.offset, end: l.position.end.offset, original: l.original, embed, subpath: rest.length ? "#" + rest.join("#") : "", alias });
        }
      };
      scan(cache.links, false);
      scan(cache.embeds, true);
      if (links.length) out.push({ src, links });
    }
    return out;
  }

  async afterRename(ctx: unknown, _from: string, to: string): Promise<void> {
    const pend = (ctx as Pending[] | undefined) ?? [];
    if (!pend.length) return;
    const always = (this.app.vault as unknown as { getConfig(k: string): unknown }).getConfig("alwaysUpdateLinks") === true;
    if (always || this.answer === true) return this.rewrite(pend, to);
    if (this.answer === false) return;
    this.queue.push({ ctx: pend, to });
    if (!this.asking) this.ask();
  }

  private ask(): void {
    this.asking = true;
    const frag = document.createDocumentFragment();
    frag.createEl("div", { text: "A shared note was renamed. Update links to it in your other notes?" });
    const row = frag.createDiv({ cls: "obmp-notice-row" });
    const yes = row.createEl("button", { text: "Update links", cls: "mod-cta" });
    const no = row.createEl("button", { text: "Not now" });
    const n = new Notice(frag, 0);
    const done = async (ans: boolean) => {
      n.hide();
      this.answer = ans;
      this.asking = false;
      const q = this.queue.splice(0);
      if (ans) for (const item of q) await this.rewrite(item.ctx, item.to);
    };
    yes.addEventListener("click", () => void done(true));
    no.addEventListener("click", () => void done(false));
  }

  async rewrite(pend: Pending[], to: string): Promise<void> {
    const target = this.app.vault.getAbstractFileByPath(to);
    if (!(target instanceof TFile)) return;
    for (const p of pend) {
      const f = this.app.vault.getAbstractFileByPath(p.src);
      if (!(f instanceof TFile)) continue;
      await this.app.vault.process(f, (text) => {
        let out = text;
        for (const l of [...p.links].sort((a, b) => b.start - a.start)) {
          if (out.slice(l.start, l.end) !== l.original) continue;
          let link = this.app.fileManager.generateMarkdownLink(target, p.src, l.subpath, l.alias);
          if (l.embed && !link.startsWith("!")) link = "!" + link;
          out = out.slice(0, l.start) + link + out.slice(l.end);
        }
        return out;
      });
    }
  }
}
