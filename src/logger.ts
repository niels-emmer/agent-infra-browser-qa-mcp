type Level = "debug" | "info" | "warn" | "error";
type Fields = Record<string, unknown>;

let debugEnabled = false;

export function setDebugLogging(enabled: boolean): void {
  debugEnabled = enabled;
}

function emit(level: Level, msg: string, fields: Fields = {}): void {
  const line = JSON.stringify({ ts: new Date().toISOString(), level, msg, ...fields });
  // All logs go to stdout as one JSON object per line (docker logs friendly).
  process.stdout.write(`${line}\n`);
}

export const logger = {
  debug(msg: string, fields?: Fields): void {
    if (debugEnabled) emit("debug", msg, fields);
  },
  info(msg: string, fields?: Fields): void {
    emit("info", msg, fields);
  },
  warn(msg: string, fields?: Fields): void {
    emit("warn", msg, fields);
  },
  error(msg: string, fields?: Fields): void {
    emit("error", msg, fields);
  },
};
