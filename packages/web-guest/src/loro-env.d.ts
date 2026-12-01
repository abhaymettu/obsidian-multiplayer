declare module "loro-web" {
  export * from "loro-crdt";
  export default function init(o: { module_or_path: BufferSource }): Promise<unknown>;
}
declare module "loro-web-wasm" {
  const base64: string;
  export default base64;
}
