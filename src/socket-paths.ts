import { isAbsolute, resolve } from 'node:path';

export type SocketPaths = {
  database: string;
  control: string;
  events: string;
};

function requiredEnvironment(name: string, value: string | undefined): string {
  if (value === undefined || value.trim().length === 0) {
    throw new Error(`missing environment variable: ${name}`);
  }
  return value;
}

function applicationPath(name: string, value: string | undefined, cwd: string): string {
  const configured = requiredEnvironment(name, value);
  return isAbsolute(configured) ? configured : resolve(cwd, configured);
}

export function loadSocketPaths(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): SocketPaths {
  return {
    database: applicationPath('TELEGRAM_INTERACTIONS_DATABASE_PATH', env.TELEGRAM_INTERACTIONS_DATABASE_PATH, cwd),
    control: applicationPath('TELEGRAM_INTERACTIONS_SOCKET_PATH', env.TELEGRAM_INTERACTIONS_SOCKET_PATH, cwd),
    events: applicationPath('TELEGRAM_INTERACTIONS_RESULT_EVENTS_SOCKET', env.TELEGRAM_INTERACTIONS_RESULT_EVENTS_SOCKET, cwd),
  };
}
