/**
 * Minimal structured logger for Cloud Run / Cloud Logging.
 *
 * One JSON object per line on stdout is parsed by Cloud Logging into `jsonPayload`, with the
 * `severity` and `message` fields promoted to the log entry. Callers must only pass
 * non-personal, already-sanitized fields.
 */
export type LogSeverity = "DEBUG" | "INFO" | "NOTICE" | "WARNING" | "ERROR";

export type LogFields = Record<string, string | number | boolean | null | undefined>;

export type LogSink = (line: string) => void;

let sink: LogSink = (line) => {
  process.stdout.write(`${line}\n`);
};

/** Test hook: replace the output sink. Returns a function that restores the previous sink. */
export function setLogSink(next: LogSink): () => void {
  const previous = sink;
  sink = next;
  return () => {
    sink = previous;
  };
}

export function logEvent(severity: LogSeverity, message: string, fields: LogFields = {}): void {
  const entry: Record<string, unknown> = { severity, message };
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined && key !== "severity" && key !== "message") {
      entry[key] = value;
    }
  }
  try {
    sink(JSON.stringify(entry));
  } catch {
    // Logging must never break request handling.
  }
}
