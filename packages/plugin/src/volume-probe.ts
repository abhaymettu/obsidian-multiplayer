// P0-8 (CARBON-SYSTEMS-CRITIQUE row 13): whether the vault volume folds case, and whether it treats the NFC and NFD
// spellings of a name as one file, is a property of the volume, not of the platform: Android shared storage folds
// case (the old platform list left it out), an external case-sensitive APFS volume on a Mac does not, NTFS folds case
// but keeps both spellings apart. At engine start the plugin writes one empty probe file in the config folder and
// stats two other spellings of its name. Any failure falls back to the platform guess.
export type ProbeAdapter = {
  write(path: string, data: string): Promise<void>;
  stat(path: string): Promise<unknown | null>;
  remove(path: string): Promise<void>;
};
export type Volume = { caseInsensitive: boolean; normInsensitive: boolean };

export async function probeVolume(a: ProbeAdapter, dir: string, tag: string): Promise<Volume | null> {
  const base = `${dir}/.obmp-probe-${tag}-`;
  const name = base + "Aé";                                   // "A" + NFD "e" + U+0301
  try {
    await a.write(name, "");
    if ((await a.stat(name)) == null) return null;                  // the write did not land: no answer
    const caseInsensitive = (await a.stat(base + "aé")) != null;
    const normInsensitive = (await a.stat(base + "Aé")) != null;
    return { caseInsensitive, normInsensitive };
  } catch {
    return null;
  } finally {
    await a.remove(name).catch(() => undefined);
  }
}

/** The platform guess, used only when the probe gives no answer. */
export function guessVolume(p: { isMacOS?: boolean; isWin?: boolean; isIosApp?: boolean; isAndroidApp?: boolean }): Volume {
  const ci = !!(p.isMacOS || p.isWin || p.isIosApp || p.isAndroidApp);
  return { caseInsensitive: ci, normInsensitive: !!(p.isMacOS || p.isIosApp) };
}
