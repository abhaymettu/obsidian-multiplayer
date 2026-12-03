/** The default share origin: the Web Guest host that share links open on. Callers with a configured origin (the
 *  plugin's Share links setting) pass that one instead. Kept apart from the crypto so the plugin's main bundle can
 *  import it alone. */
export const SHARE_ORIGIN = "https://mp-share.abhaymettu.com";
