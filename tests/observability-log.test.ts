import { describe, expect, it } from "vitest";
import { logEvent, setLogSink } from "../src/observability/log.js";

describe("structured logger", () => {
  it("writes one Cloud Logging JSON line with severity and message, skipping undefined fields", () => {
    const lines: string[] = [];
    const restore = setLogSink((line) => lines.push(line));
    try {
      logEvent("WARNING", "hello", { event: "x", n: 1, ok: true, empty: null, skip: undefined });
    } finally {
      restore();
    }
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toEqual({
      severity: "WARNING",
      message: "hello",
      event: "x",
      n: 1,
      ok: true,
      empty: null
    });
  });

  it("never lets fields override severity or message", () => {
    const lines: string[] = [];
    const restore = setLogSink((line) => lines.push(line));
    try {
      logEvent("INFO", "real", { severity: "ERROR", message: "spoofed" });
    } finally {
      restore();
    }
    expect(JSON.parse(lines[0]!)).toEqual({ severity: "INFO", message: "real" });
  });

  it("swallows sink failures so request handling never breaks", () => {
    const restore = setLogSink(() => {
      throw new Error("sink down");
    });
    try {
      expect(() => logEvent("ERROR", "boom")).not.toThrow();
    } finally {
      restore();
    }
  });
});
