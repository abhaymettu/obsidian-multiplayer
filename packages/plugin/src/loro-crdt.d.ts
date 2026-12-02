declare module "loro-crdt/web" {
  export function initSync(input: { module: Uint8Array }): { memory?: WebAssembly.Memory };
}
