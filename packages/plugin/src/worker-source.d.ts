declare module "obmp:engine-payload" {
  const payload: { worker: { z: string; n: number }; wasm: { z: string; n: number } };
  export default payload;
}
