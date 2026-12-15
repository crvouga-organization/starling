import { execFile } from "node:child_process";
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { sealArchive } from "emulates/runtime/core";
import { expect, it } from "vitest";

const run = promisify(execFile);

it("checks protocol health and snapshots a standalone PostgreSQL and Stripe fleet", async () => {
  const root = await mkdtemp(join(tmpdir(), "starling-services-"));
  const supervisor = async (...args: string[]) => {
    const { stdout } = await run(process.execPath, [resolve("container/sandbox-supervisor.mjs"), "emulates", ...args], {
      env: {
        ...process.env,
        PATH: resolve("node_modules/.bin") + ":" + process.env.PATH,
        STARLING_STATE_DIR: join(root, "state"),
        STARLING_WORKSPACE_DIR: root,
        STARLING_EMULATES_ROOT: process.cwd(),
        EMULATES_ADMIN_KEY: "starling-fleet-test-key",
      },
    });
    return JSON.parse(stdout);
  };
  try {
    await writeFile(join(root, "emulates.json"), JSON.stringify({
      control: { port: 0 },
      services: { postgres: { protocol: "postgres", port: 0, database: "orders" }, stripe: { port: 0 } },
    }));
    const started = await supervisor("start", "--no-dashboard");
    expect(started.services.sort()).toEqual(["postgres", "stripe"]);
    expect((await supervisor("start", "--no-dashboard")).services.sort()).toEqual(["postgres", "stripe"]);
    const status = await supervisor("status");
    expect(status.ready).toBe(true);
    expect(Object.keys(status.services).sort()).toEqual(["postgres", "stripe"]);
    expect((await supervisor("wait-idle")).idle).toBe(true);
    const file = join(root, "archive.json");
    expect((await supervisor("export", "--out=" + file)).bytes).toBeGreaterThan(0);
    expect((await supervisor("import", "--in=" + file)).imported).toBe(true);
    const { sha256, ...content } = JSON.parse(await readFile(file, "utf8"));
    // Versions shipped in the previous Starling sandbox image.
    const { services } = content.namespaces.default;
    services.postgres.packageVersion = "1.2.1";
    services.stripe.packageVersion = "1.2.1";
    const previous = JSON.stringify(sealArchive(content));
    await writeFile(file, previous);
    expect((await supervisor("import", "--in=" + file)).imported).toBe(true);
    expect(await readFile(file, "utf8")).toBe(previous);

    services.postgres.packageVersion = "3.27.1";
    services.postgres.state.format = "legacy.postgres/v1";
    services.stripe.packageVersion = "3.23.1";
    services.stripe.state.format = "legacy.snapshot/v1";
    const legacy = JSON.stringify(sealArchive({ ...content, format: "legacy.fleet/v1" }));
    await writeFile(file, legacy);
    expect((await supervisor("import", "--in=" + file)).imported).toBe(true);
    expect(await readFile(file, "utf8")).toBe(legacy);
    await writeFile(file, JSON.stringify({ ...JSON.parse(legacy), sha256 }));
    await expect(supervisor("import", "--in=" + file)).rejects.toThrow("Corrupt legacy fleet archive");
    await supervisor("stop");
    await rename(join(root, "emulates.json"), join(root, "legacy.json"));
    expect((await supervisor("start", "--no-dashboard")).services.sort()).toEqual(["postgres", "stripe"]);
  } finally {
    await supervisor("stop");
    await rm(root, { recursive: true, force: true });
  }
});
