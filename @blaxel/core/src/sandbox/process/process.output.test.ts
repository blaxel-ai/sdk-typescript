import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("../../common/env.js", () => ({ env: process.env }));
import * as nodeFs from "fs";
import * as os from "os";
import * as nodePath from "path";
import { SandboxProcess } from "./process.js";
import { SandboxFileSystem } from "../filesystem/filesystem.js";
import type { Sandbox } from "../../client/types.gen.js";

const sandbox = { metadata: { name: "local" }, spec: {}, forceUrl: "http://localhost", headers: {} } as Sandbox;
const MARKER = "[... truncated, see the process log file for the full output ...]\n";
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const raw = (body: string, { offset = 0, size = body.length, retained = 0, status = "completed" } = {}) =>
  new Response(body, {
    headers: {
      "content-type": "application/octet-stream",
      "X-Log-Offset": String(offset),
      "X-Log-Size": String(size),
      "X-Log-Retained-Offset": String(retained),
      "X-Log-Truncated": "false",
      "X-Process-Status": status,
    },
  });

// The plain-text 404 gin sends for a route an older sandbox does not have.
const noRoute = () => new Response("404 page not found", { status: 404, headers: { "content-type": "text/plain" } });

type Route = (url: URL, request: Request) => Response | undefined;
function serve(route: Route) {
  const fetch = vi.fn((input: Request) => {
    const request = input instanceof Request ? input : new Request(input);
    const response = route(new URL(request.url), request);
    if (!response) throw new Error(`unexpected request ${request.method} ${request.url}`);
    return Promise.resolve(response);
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

describe("process output ranges", () => {
  it("readOutput returns the bytes and their place in the stream", async () => {
    const fetch = serve((url) => {
      expect(url.pathname).toBe("/process/build/logs/raw");
      expect(url.searchParams.get("stream")).toBe("stderr");
      expect(url.searchParams.get("offset")).toBe("10");
      expect(url.searchParams.get("limit")).toBe("5");
      return raw("hello", { offset: 10, size: 100, retained: 4, status: "running" });
    });
    const range = await new SandboxProcess(sandbox).readOutput("build", { stream: "stderr", offset: 10, limit: 5 });
    expect(new TextDecoder().decode(range.data)).toBe("hello");
    expect(range).toMatchObject({ offset: 10, size: 100, retainedOffset: 4, truncated: false, status: "running" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("readOutput says when the sandbox is too old", async () => {
    serve(() => noRoute());
    await expect(new SandboxProcess(sandbox).readOutput("build")).rejects.toThrow("needs a newer sandbox API");
  });

  it("logs returns all of each stream, marked when its head was released", async () => {
    serve((url) => {
      const stream = url.searchParams.get("stream");
      return stream === "stdout" ? raw("tail of a long stdout", { offset: 4096, size: 5000, retained: 4096 }) : raw("err");
    });
    const p = new SandboxProcess(sandbox);
    expect(await p.logs("build", "stdout")).toBe(`${MARKER}tail of a long stdout`);
    expect(await p.logs("build", "stderr")).toBe("err");
    expect(await p.logs("build")).toBe(`${MARKER}tail of a long stdouterr`);
  });

  it("logs falls back to the snapshot endpoint on an older sandbox", async () => {
    serve((url) => url.pathname.endsWith("/logs/raw") ? noRoute() : json({ stdout: "out", stderr: "err", logs: "outerr" }));
    expect(await new SandboxProcess(sandbox).logs("build", "stdout")).toBe("out");
  });

  it("logs falls back to the snapshot endpoint for a process with no output file", async () => {
    // The raw endpoint answers a JSON 404 for a process with no output file
    // (one restored from an older state); /logs still serves it from memory.
    serve((url) => url.pathname.endsWith("/logs/raw")
      ? json({ error: "process output file is unavailable" }, 404)
      : json({ stdout: "out", stderr: "err", logs: "outerr" }));
    const p = new SandboxProcess(sandbox);
    expect(await p.logs("build", "stdout")).toBe("out");
    expect(await p.logs("build")).toBe("outerr");
  });

  it("logs still rejects an unknown process", async () => {
    serve(() => json({ error: "process not found" }, 404));
    await expect(new SandboxProcess(sandbox).logs("missing")).rejects.toMatchObject({ status: 404 });
  });

  it("wait replaces truncated output with everything the sandbox holds", async () => {
    const full = "x".repeat(200_000);
    serve((url) => {
      if (url.pathname === "/process/build/wait") {
        return json({ pid: "42", status: "completed", exitCode: 0, stdout: `${MARKER}${"x".repeat(65536)}`, stderr: "warn", logs: "" });
      }
      if (url.pathname === "/process/42/logs/raw" && url.searchParams.get("stream") === "stdout") return raw(full);
      return undefined;
    });
    const done = await new SandboxProcess(sandbox).wait("build");
    expect(done.stdout).toBe(full);
    expect(done.stderr).toBe("warn");
    expect(done.logs).toBe(`${full}warn`);
  });

  it("wait keeps the tail when the sandbox cannot serve ranges", async () => {
    const tail = `${MARKER}last bytes`;
    serve((url) => url.pathname.endsWith("/wait")
      ? json({ pid: "42", status: "completed", exitCode: 0, stdout: tail, stderr: "", logs: tail })
      : noRoute());
    expect((await new SandboxProcess(sandbox).wait("build")).stdout).toBe(tail);
  });

  it("exec with waitForCompletion returns the whole output", async () => {
    serve((url, request) => {
      if (url.pathname === "/process" && request.method === "POST") {
        return json({ pid: "7", status: "completed", exitCode: 0, stdout: `${MARKER}tail`, stderr: "", logs: "" });
      }
      if (url.pathname === "/process/7/logs/raw") return raw("the whole output");
      return undefined;
    });
    const result = await new SandboxProcess(sandbox).exec({ command: "make", waitForCompletion: true });
    expect(result.stdout).toBe("the whole output");
  });

  it("wait rejects with the caller's reason when cancelled while reading the output", async () => {
    const controller = new AbortController();
    serve((url, request) => {
      if (url.pathname.endsWith("/logs/raw")) {
        controller.abort(new Error("stop"));
        if (request.signal.aborted) throw request.signal.reason;
        return raw("whole");
      }
      return json({ pid: "42", status: "completed", exitCode: 0, stdout: `${MARKER}tail`, stderr: "", logs: "" });
    });
    await expect(new SandboxProcess(sandbox).wait("build", { signal: controller.signal })).rejects.toThrow("stop");
  });

  it("does not read ranges when nothing was truncated", async () => {
    const fetch = serve((url) => url.pathname.endsWith("/wait")
      ? json({ pid: "42", status: "completed", exitCode: 0, stdout: "short", stderr: "", logs: "short" })
      : undefined);
    expect((await new SandboxProcess(sandbox).wait("build")).stdout).toBe("short");
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe("filesystem streamed reads", () => {
  const bytes = new TextEncoder().encode("0123456789");

  it("readStream asks for the range and streams the body", async () => {
    serve((url, request) => {
      expect(decodeURIComponent(url.pathname)).toBe("/filesystem//app/out.bin");
      expect(request.headers.get("accept")).toBe("application/octet-stream");
      expect(request.headers.get("range")).toBe("bytes=2-5");
      return new Response(bytes.slice(2, 6), { status: 206, headers: { "content-type": "application/octet-stream" } });
    });
    const stream = await new SandboxFileSystem(sandbox, new SandboxProcess(sandbox)).readStream("/app/out.bin", { offset: 2, length: 4 });
    expect(await new Response(stream).text()).toBe("2345");
  });

  it("readStream with no range asks for the whole file", async () => {
    serve((_, request) => {
      expect(request.headers.get("range")).toBeNull();
      return new Response(bytes, { headers: { "content-type": "application/octet-stream" } });
    });
    const stream = await new SandboxFileSystem(sandbox, new SandboxProcess(sandbox)).readStream("/app/out.bin");
    expect(await new Response(stream).text()).toBe("0123456789");
  });

  it("readStream cuts a whole-file 200 down to the range when the Range header is ignored", async () => {
    serve(() => new Response(bytes, { headers: { "content-type": "application/octet-stream" } }));
    const fsys = new SandboxFileSystem(sandbox, new SandboxProcess(sandbox));
    expect(await new Response(await fsys.readStream("/app/out.bin", { offset: 2, length: 4 })).text()).toBe("2345");
    expect(await new Response(await fsys.readStream("/app/out.bin", { offset: 7 })).text()).toBe("789");
  });

  it("readStream keeps # and ? as part of the file name", async () => {
    serve((url) => {
      expect(url.search).toBe("");
      expect(url.hash).toBe("");
      expect(decodeURIComponent(url.pathname)).toBe("/filesystem//tmp/report#final?.txt");
      return new Response(bytes, { headers: { "content-type": "application/octet-stream" } });
    });
    const stream = await new SandboxFileSystem(sandbox, new SandboxProcess(sandbox)).readStream("/tmp/report#final?.txt");
    expect(await new Response(stream).text()).toBe("0123456789");
  });

  it("download writes a private file privately and applies the mode at the end", async () => {
    const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), "bl-download-"));
    const destination = nodePath.join(dir, "secret.bin");
    let partialMode = -1;
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(bytes); },
      pull(controller) {
        const partial = nodeFs.readdirSync(dir).find((name) => name.endsWith(".part"));
        partialMode = nodeFs.statSync(nodePath.join(dir, partial as string)).mode & 0o777;
        controller.close();
      },
    });
    serve(() => new Response(body, { headers: { "content-type": "application/octet-stream" } }));
    await new SandboxFileSystem(sandbox, new SandboxProcess(sandbox)).download("/app/secret.bin", destination, { mode: 0o640 });
    expect(partialMode).toBe(0o600);
    expect(nodeFs.statSync(destination).mode & 0o777).toBe(0o640);
    nodeFs.rmSync(dir, { recursive: true });
  });

  it("readStream rejects a directory instead of returning its listing", async () => {
    serve(() => json({ name: "app", path: "/app", files: [], subdirectories: [] }));
    const fsys = new SandboxFileSystem(sandbox, new SandboxProcess(sandbox));
    await expect(fsys.readStream("/app")).rejects.toThrow("is a directory");

    // A JSON file is a download: it carries Content-Disposition.
    serve(() => new Response("{}", { headers: { "content-type": "application/json", "content-disposition": 'attachment; filename="a.json"' } }));
    expect(await new Response(await fsys.readStream("/app/a.json")).text()).toBe("{}");
  });

  it("download keeps the mode of the file it replaces unless one is given", async () => {
    const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), "bl-download-"));
    const destination = nodePath.join(dir, "key.pem");
    nodeFs.writeFileSync(destination, "old", { mode: 0o600 });
    nodeFs.chmodSync(destination, 0o600);
    const fsys = new SandboxFileSystem(sandbox, new SandboxProcess(sandbox));
    serve(() => new Response(bytes, { headers: { "content-type": "application/octet-stream" } }));
    await fsys.download("/app/key.pem", destination);
    expect(nodeFs.statSync(destination).mode & 0o777).toBe(0o600);
    await fsys.download("/app/key.pem", destination, { mode: 0o644 });
    expect(nodeFs.statSync(destination).mode & 0o777).toBe(0o644);
    nodeFs.rmSync(destination);
    await fsys.download("/app/key.pem", destination);
    expect(nodeFs.statSync(destination).mode & 0o777).toBe(0o644);
    nodeFs.rmSync(dir, { recursive: true });
  });

  it("download keeps writing a chunk until all of it is on disk", async () => {
    const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), "bl-download-"));
    const destination = nodePath.join(dir, "out.bin");
    const realOpen = nodeFs.promises.open;
    // A file handle whose write() takes at most 3 bytes at a time.
    vi.spyOn(nodeFs.promises, "open").mockImplementation(async (...args: Parameters<typeof realOpen>) => {
      const handle = await realOpen(...args);
      const write = handle.write.bind(handle) as (b: Uint8Array, offset: number, length: number) => Promise<{ bytesWritten: number }>;
      return Object.assign(handle, {
        write: (buffer: Uint8Array, offset = 0) => write(buffer, offset, Math.min(3, buffer.length - offset)),
      });
    });
    serve(() => new Response(bytes, { headers: { "content-type": "application/octet-stream" } }));
    await new SandboxFileSystem(sandbox, new SandboxProcess(sandbox)).download("/app/out.bin", destination);
    expect(nodeFs.readFileSync(destination, "utf8")).toBe("0123456789");
    nodeFs.rmSync(dir, { recursive: true });
  });

  it("download streams to disk and leaves no partial file on failure", async () => {
    const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), "bl-download-"));
    const destination = nodePath.join(dir, "out.bin");
    const fsys = new SandboxFileSystem(sandbox, new SandboxProcess(sandbox));

    serve(() => new Response(bytes, { headers: { "content-type": "application/octet-stream" } }));
    await fsys.download("/app/out.bin", destination);
    expect(nodeFs.readFileSync(destination, "utf8")).toBe("0123456789");

    const failing = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(bytes); controller.error(new Error("connection lost")); },
    });
    serve(() => new Response(failing, { headers: { "content-type": "application/octet-stream" } }));
    await expect(fsys.download("/app/out.bin", destination)).rejects.toThrow("connection lost");
    expect(nodeFs.readdirSync(dir)).toEqual(["out.bin"]);
    expect(nodeFs.readFileSync(destination, "utf8")).toBe("0123456789");
    nodeFs.rmSync(dir, { recursive: true });
  });

  it("download restarts after a connection reset mid-file", async () => {
    const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), "bl-download-"));
    const destination = nodePath.join(dir, "out.bin");
    let attempts = 0;
    const fetch = serve(() => {
      attempts++;
      if (attempts > 1) return new Response(bytes, { headers: { "content-type": "application/octet-stream" } });
      const reset = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes.slice(0, 5));
          controller.error(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }));
        },
      });
      return new Response(reset, { headers: { "content-type": "application/octet-stream" } });
    });
    await new SandboxFileSystem(sandbox, new SandboxProcess(sandbox)).download("/app/out.bin", destination);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(nodeFs.readFileSync(destination, "utf8")).toBe("0123456789");
    expect(nodeFs.readdirSync(dir)).toEqual(["out.bin"]);
    nodeFs.rmSync(dir, { recursive: true });
  });

  it("download sends no request when the local file cannot be created", async () => {
    const fetch = serve(() => new Response(bytes, { headers: { "content-type": "application/octet-stream" } }));
    const destination = nodePath.join(os.tmpdir(), "bl-no-such-dir", "nested", "out.bin");
    await expect(new SandboxFileSystem(sandbox, new SandboxProcess(sandbox)).download("/app/out.bin", destination))
      .rejects.toMatchObject({ code: "ENOENT" });
    expect(fetch).not.toHaveBeenCalled();
  });
});
