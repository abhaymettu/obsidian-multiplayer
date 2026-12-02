import { TFile, TFolder, type TAbstractFile } from "obsidian";

/** File-menu share action: notes, canvases, bases and folders. */
export function shareMenuEligible(file: TAbstractFile): boolean {
  if (file instanceof TFolder) return true;
  return file instanceof TFile && ["md", "canvas", "base"].includes(file.extension);
}
