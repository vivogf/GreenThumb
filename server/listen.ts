// @types/node 20.16 does not declare reusePort on ListenOptions; Node 22 accepts it.
export interface ServerListenOptions {
  port: number;
  host: string;
  reusePort?: boolean;
}

// reusePort is Linux-only in practice: Node on macOS rejects it with ENOTSUP.
export function listenOptions(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): ServerListenOptions {
  const options: ServerListenOptions = {
    port: parseInt(env.PORT || "5000", 10),
    host: env.HOST ?? "0.0.0.0",
  };
  if (platform === "linux") options.reusePort = true;
  return options;
}
