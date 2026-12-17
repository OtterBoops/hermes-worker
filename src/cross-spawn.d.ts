declare module "cross-spawn" {
  import type { ChildProcess, SpawnOptions } from "node:child_process";
  const crossSpawn: (command: string, args?: readonly string[], options?: SpawnOptions) => ChildProcess;
  export default crossSpawn;
}
