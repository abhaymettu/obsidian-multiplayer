// esbuild.config.mjs resolves this to the bundled engine Worker as one string.
declare module "obmp:engine-worker" {
  const source: string;
  export default source;
}
