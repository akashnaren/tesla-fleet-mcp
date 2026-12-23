import { execFileSync } from "node:child_process";
import { mkdtemp, readFile } from "node:fs/promises";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { TeslaHttp } from "../src/tesla/http.js";

describe("proxy TLS and CA handling", () => {
  it("rejects a private proxy certificate by default and accepts TESLA_PROXY_CA or TESLA_PROXY_INSECURE", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tesla-proxy-tls-"));
    const keyFile = join(dir, "tls-key.pem");
    const certFile = join(dir, "tls-cert.pem");
    execFileSync("openssl", [
      "req",
      "-x509",
      "-nodes",
      "-newkey",
      "rsa:2048",
      "-keyout",
      keyFile,
      "-out",
      certFile,
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=DNS:localhost,IP:127.0.0.1",
    ]);

    const proxy = createServer(
      {
        key: await readFile(keyFile),
        cert: await readFile(certFile),
      },
      (_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ response: { result: true } }));
      },
    );
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", () => resolve()));
    const address = proxy.address();
    if (!address || typeof address === "string") {
      throw new Error("proxy failed to bind");
    }
    const baseUrl = `https://127.0.0.1:${address.port}`;
    const request = {
      method: "POST" as const,
      path: "/api/1/vehicles/5YJ3E1EA1KF000001/command/door_lock",
      body: {},
      token: "access-token-value",
      baseUrl,
    };

    try {
      await expect(new TeslaHttp().request(request, true)).rejects.toThrow();
      await expect(new TeslaHttp(fetch, { caFile: certFile }).request(request, true)).resolves.toMatchObject({
        status: 200,
      });
      await expect(new TeslaHttp(fetch, { insecure: true }).request(request, true)).resolves.toMatchObject({
        status: 200,
      });
    } finally {
      await new Promise<void>((resolve, reject) => {
        proxy.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });
});
