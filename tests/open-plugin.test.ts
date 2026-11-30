import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readJson = (file: string) => JSON.parse(fs.readFileSync(path.join(ROOT, file), "utf8"));

describe("Open Plugins package (Cursor Directory)", () => {
  it("ships a closed-schema plugin.json manifest in sync with package.json and the README intro", () => {
    const manifest = readJson("plugin.json");
    const pkg = readJson("package.json");
    const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");

    expect(manifest.$schema).toBe("https://agent-plugins.org/schemas/1.0.0/plugin.schema.json");
    expect(Object.keys(manifest).sort()).toEqual(
      ["$schema", "author", "description", "homepage", "keywords", "license", "name", "repository", "version"]
    );
    expect(manifest.name).toMatch(/^[a-z0-9](?:[a-z0-9]|[-.](?![-.]))*[a-z0-9]$/);
    expect(manifest.version).toBe(pkg.version);
    expect(readme).toContain(manifest.description);
    expect(manifest.description).not.toMatch(/visual|photo|promo|mcpb/i);
  });

  it("declares the hosted server in mcp.json (Open Plugins) and .mcp.json (Cursor auto-detect)", () => {
    const mcp = readJson("mcp.json");
    expect(Object.keys(mcp).sort()).toEqual(["$schema", "mcpServers"]);
    expect(mcp.$schema).toBe("https://agent-plugins.org/schemas/1.0.0/mcp.schema.json");
    expect(mcp.mcpServers.shopcart).toEqual({
      type: "streamable-http",
      url: "https://shopcart.wals.pro/mcp"
    });

    const cursorMcp = readJson(".mcp.json");
    expect(cursorMcp.mcpServers.shopcart.url).toBe("https://shopcart.wals.pro/mcp");
    expect(fs.existsSync(path.join(ROOT, "skills", "shopcart-mcp", "SKILL.md"))).toBe(true);
  });
});
