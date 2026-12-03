// Mobile lifecycle: backgrounding first pushes every binding's editor state toward the engine, then closes sockets
// after a bounded outbox drain. Desktop minimization keeps sync live.
export interface LifecyclePlatform { isMobile: boolean }
interface LifecycleBinding { flush(force?: boolean): void }
interface LifecycleController {
  views: Map<unknown, { binding: LifecycleBinding }>;
  suspend(o?: { drainMs?: number }): Promise<void>;
  resume(): Promise<void>;
}
interface LifecyclePlugin {
  registerDomEvent(el: unknown, type: string, cb: () => void): void;
}

export function installLifecycle(plugin: LifecyclePlugin, ctrl: LifecycleController, platform: LifecyclePlatform): void {
  const doc = window.document;   // the app's own window: mobile has no popouts
  const hidden = () => {
    if (!platform.isMobile) return;
    for (const vb of ctrl.views.values()) vb.binding.flush(true);
    void ctrl.suspend({ drainMs: 1500 });
  };
  const visible = () => {
    if (!platform.isMobile) return;
    if (doc.visibilityState === "visible") void ctrl.resume();
  };
  plugin.registerDomEvent(doc, "visibilitychange", () => {
    if (doc.visibilityState === "hidden") hidden();
    else visible();
  });
  plugin.registerDomEvent(window, "pagehide", hidden);
}
