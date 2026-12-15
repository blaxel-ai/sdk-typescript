import { mkdtempSync, openSync, renameSync, statSync, rmSync, truncateSync, utimesSync, writeFileSync, writeSync, closeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as nodeFs from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  MultipartInitiateResponse,
  MultipartPartInfo,
  MultipartUploadPartResponse,
  SuccessResponse,
} from "../../@blaxel/core/src/sandbox/client/index.js";
import { multipartChunkSize, SandboxFileSystem } from "../../@blaxel/core/src/sandbox/filesystem/filesystem.js";

type MultipartUploadHarness = {
  uploadWithMultipart(
    path: string,
    blob: Blob,
    permissions?: string,
  ): Promise<SuccessResponse>;
  initiateMultipartUpload(
    path: string,
    permissions?: string,
  ): Promise<MultipartInitiateResponse>;
  uploadPart(
    uploadId: string,
    partNumber: number,
    fileBlob: Blob,
  ): Promise<MultipartUploadPartResponse>;
  completeMultipartUpload(
    uploadId: string,
    parts: Array<MultipartPartInfo>,
  ): Promise<SuccessResponse>;
  abortMultipartUpload(uploadId: string): Promise<SuccessResponse>;
  writeBinary(path: string, content: string): Promise<SuccessResponse>;
};

function createMultipartHarness(): MultipartUploadHarness {
  return Object.create(SandboxFileSystem.prototype) as MultipartUploadHarness;
}

function waitForPartUpload(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 5);
  });
}

describe("SandboxFileSystem multipart upload failure handling", () => {
  it("aborts the multipart upload when a part upload fails", async () => {
    const filesystem = createMultipartHarness();
    const uploadedParts: number[] = [];
    const abortedUploadIds: string[] = [];
    let completeCalled = false;

    filesystem.initiateMultipartUpload = () => {
      return Promise.resolve({ uploadId: "upload-fail" });
    };
    filesystem.uploadPart = async (_uploadId, partNumber) => {
      await waitForPartUpload();
      uploadedParts.push(partNumber);
      if (partNumber === 2) {
        throw new Error("part 2 failed");
      }
      return { partNumber, etag: `etag-${partNumber}` };
    };
    filesystem.completeMultipartUpload = () => {
      completeCalled = true;
      return Promise.resolve({ message: "completed" });
    };
    filesystem.abortMultipartUpload = (uploadId) => {
      abortedUploadIds.push(uploadId);
      return Promise.resolve({ message: "aborted" });
    };

    const blob = new Blob([new Uint8Array(11 * 1024 * 1024)]);

    await expect(
      filesystem.uploadWithMultipart("/tmp/large-file.bin", blob),
    ).rejects.toThrow("part 2 failed");

    expect(abortedUploadIds).toEqual(["upload-fail"]);
    expect(completeCalled).toBe(false);
    expect(uploadedParts).toContain(2);
  });
});

describe("SandboxFileSystem.writeBinary from a local file path", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function tempFile(bytes: Uint8Array): string {
    const dir = mkdtempSync(join(tmpdir(), "bl-multipart-"));
    dirs.push(dir);
    const file = join(dir, "large.bin");
    writeFileSync(file, bytes);
    return file;
  }

  it("streams a file above the multipart threshold part by part from disk", async () => {
    const filesystem = createMultipartHarness();
    const size = 11 * 1024 * 1024 + 123;
    const source = new Uint8Array(size);
    for (let i = 0; i < size; i++) source[i] = (i * 31) % 251;
    const file = tempFile(source);

    const received = new Map<number, Uint8Array>();
    let completedParts: MultipartPartInfo[] = [];
    filesystem.initiateMultipartUpload = () => Promise.resolve({ uploadId: "upload-file" });
    filesystem.uploadPart = async (_uploadId, partNumber, fileBlob) => {
      received.set(partNumber, new Uint8Array(await fileBlob.arrayBuffer()));
      return { partNumber, etag: `etag-${partNumber}` };
    };
    filesystem.completeMultipartUpload = (_uploadId, parts) => {
      completedParts = parts;
      return Promise.resolve({ message: "completed" });
    };
    filesystem.abortMultipartUpload = () => Promise.reject(new Error("must not abort"));

    await expect(filesystem.writeBinary("/tmp/large.bin", file)).resolves.toEqual({
      message: "completed",
    });

    expect(completedParts.map((part) => part.partNumber)).toEqual([1, 2, 3]);
    const uploaded = Buffer.concat([1, 2, 3].map((n) => received.get(n)!));
    expect(uploaded.length).toBe(size);
    expect(uploaded.equals(Buffer.from(source))).toBe(true);
  });

  it("aborts the upload when the file shrinks while it is being read", async () => {
    const filesystem = createMultipartHarness();
    const file = tempFile(new Uint8Array(21 * 1024 * 1024));
    const abortedUploadIds: string[] = [];

    filesystem.initiateMultipartUpload = () => Promise.resolve({ uploadId: "upload-shrink" });
    filesystem.uploadPart = async (_uploadId, partNumber) => {
      // Truncate during part 1: parts 4-5 are read only after a worker frees up, so their reads come up short.
      if (partNumber === 1) truncateSync(file, 1024);
      await waitForPartUpload();
      return { partNumber, etag: `etag-${partNumber}` };
    };
    filesystem.completeMultipartUpload = () => Promise.resolve({ message: "completed" });
    filesystem.abortMultipartUpload = (uploadId) => {
      abortedUploadIds.push(uploadId);
      return Promise.resolve({ message: "aborted" });
    };

    await expect(filesystem.writeBinary("/tmp/large.bin", file)).rejects.toThrow(
      "changed during upload",
    );
    expect(abortedUploadIds).toEqual(["upload-shrink"]);
  });

  it("aborts the upload when the file is rewritten in place at the same size", async () => {
    const filesystem = createMultipartHarness();
    const file = tempFile(new Uint8Array(11 * 1024 * 1024));
    const abortedUploadIds: string[] = [];
    let completeCalled = false;

    filesystem.initiateMultipartUpload = () => Promise.resolve({ uploadId: "upload-rewrite" });
    filesystem.uploadPart = async (_uploadId, partNumber) => {
      if (partNumber === 1) {
        // Same-size in-place write: every read still returns its full range.
        const fd = openSync(file, "r+");
        writeSync(fd, Buffer.from("rewritten"), 0, 9, 0);
        closeSync(fd);
        const later = new Date(Date.now() + 5000);
        utimesSync(file, later, later);
      }
      await waitForPartUpload();
      return { partNumber, etag: `etag-${partNumber}` };
    };
    filesystem.completeMultipartUpload = () => {
      completeCalled = true;
      return Promise.resolve({ message: "completed" });
    };
    filesystem.abortMultipartUpload = (uploadId) => {
      abortedUploadIds.push(uploadId);
      return Promise.resolve({ message: "aborted" });
    };

    await expect(filesystem.writeBinary("/tmp/large.bin", file)).rejects.toThrow(
      "changed during upload",
    );
    expect(completeCalled).toBe(false);
    expect(abortedUploadIds).toEqual(["upload-rewrite"]);
  });

  it("aborts the upload when an in-place rewrite restores the original mtime", async () => {
    const filesystem = createMultipartHarness();
    const file = tempFile(new Uint8Array(11 * 1024 * 1024));
    // Whole-second mtime so the writer can restore it exactly.
    const wholeSecond = Math.floor(Date.now() / 1000) - 60;
    utimesSync(file, wholeSecond, wholeSecond);
    const original = statSync(file);
    const abortedUploadIds: string[] = [];
    let completeCalled = false;

    filesystem.initiateMultipartUpload = () => Promise.resolve({ uploadId: "upload-mtime" });
    filesystem.uploadPart = async (_uploadId, partNumber) => {
      if (partNumber === 1) {
        const fd = openSync(file, "r+");
        writeSync(fd, Buffer.from("rewritten"), 0, 9, 0);
        closeSync(fd);
        utimesSync(file, wholeSecond, wholeSecond);
      }
      await waitForPartUpload();
      return { partNumber, etag: `etag-${partNumber}` };
    };
    filesystem.completeMultipartUpload = () => {
      completeCalled = true;
      return Promise.resolve({ message: "completed" });
    };
    filesystem.abortMultipartUpload = (uploadId) => {
      abortedUploadIds.push(uploadId);
      return Promise.resolve({ message: "aborted" });
    };

    await expect(filesystem.writeBinary("/tmp/large.bin", file)).rejects.toThrow(
      "changed during upload",
    );
    expect(statSync(file).mtimeMs).toBe(original.mtimeMs);
    expect(completeCalled).toBe(false);
    expect(abortedUploadIds).toEqual(["upload-mtime"]);
  });

  it("uploads the original bytes when another file is renamed over the path", async () => {
    const filesystem = createMultipartHarness();
    const size = 11 * 1024 * 1024;
    const original = new Uint8Array(size).fill(7);
    const file = tempFile(original);
    const replacement = `${file}.new`;
    writeFileSync(replacement, new Uint8Array(size).fill(9));

    const received = new Map<number, Uint8Array>();
    filesystem.initiateMultipartUpload = () => Promise.resolve({ uploadId: "upload-rename" });
    filesystem.uploadPart = async (_uploadId, partNumber, fileBlob) => {
      if (partNumber === 1) renameSync(replacement, file);
      received.set(partNumber, new Uint8Array(await fileBlob.arrayBuffer()));
      return { partNumber, etag: `etag-${partNumber}` };
    };
    filesystem.completeMultipartUpload = () => Promise.resolve({ message: "completed" });
    filesystem.abortMultipartUpload = () => Promise.reject(new Error("must not abort"));

    await expect(filesystem.writeBinary("/tmp/large.bin", file)).resolves.toEqual({
      message: "completed",
    });
    const uploaded = Buffer.concat([...received.keys()].sort((a, b) => a - b).map((n) => received.get(n)!));
    expect(uploaded.equals(Buffer.from(original))).toBe(true);
  });

  it("uploads the original bytes when the source is rotated to a new name", async () => {
    const filesystem = createMultipartHarness();
    const size = 11 * 1024 * 1024;
    const original = new Uint8Array(size).fill(5);
    const file = tempFile(original);

    const received = new Map<number, Uint8Array>();
    filesystem.initiateMultipartUpload = () => Promise.resolve({ uploadId: "upload-rotate" });
    filesystem.uploadPart = async (_uploadId, partNumber, fileBlob) => {
      if (partNumber === 1) {
        // Log rotation: move the open file away, start a new one at the path.
        renameSync(file, `${file}.1`);
        writeFileSync(file, new Uint8Array(size).fill(6));
      }
      received.set(partNumber, new Uint8Array(await fileBlob.arrayBuffer()));
      return { partNumber, etag: `etag-${partNumber}` };
    };
    filesystem.completeMultipartUpload = () => Promise.resolve({ message: "completed" });
    filesystem.abortMultipartUpload = () => Promise.reject(new Error("must not abort"));

    await expect(filesystem.writeBinary("/tmp/large.bin", file)).resolves.toEqual({
      message: "completed",
    });
    const uploaded = Buffer.concat([...received.keys()].sort((a, b) => a - b).map((n) => received.get(n)!));
    expect(uploaded.equals(Buffer.from(original))).toBe(true);
  });

  it("aborts when the rotated source is appended to while its bytes are re-checked", async () => {
    const filesystem = createMultipartHarness();
    const size = 11 * 1024 * 1024;
    const file = tempFile(new Uint8Array(size).fill(3));
    const rotated = `${file}.1`;

    // 3 part reads, then the re-check reads: append to the old file during the 2nd one.
    const realOpen = nodeFs.promises.open.bind(nodeFs.promises);
    const openSpy = vi.spyOn(nodeFs.promises, "open").mockImplementation(async (...args) => {
      const handle = await realOpen(...(args as Parameters<typeof realOpen>));
      let reads = 0;
      const realRead = handle.read.bind(handle) as (...a: unknown[]) => Promise<{ bytesRead: number }>;
      (handle as unknown as { read: (...a: unknown[]) => Promise<{ bytesRead: number }> }).read = async (...readArgs) => {
        reads++;
        if (reads === 5) nodeFs.appendFileSync(rotated, "late record");
        return realRead(...readArgs);
      };
      return handle;
    });

    const abortedUploadIds: string[] = [];
    let completeCalled = false;
    filesystem.initiateMultipartUpload = () => Promise.resolve({ uploadId: "upload-append" });
    filesystem.uploadPart = async (_uploadId, partNumber) => {
      if (partNumber === 1) {
        renameSync(file, rotated);
        writeFileSync(file, "new log");
      }
      await waitForPartUpload();
      return { partNumber, etag: `etag-${partNumber}` };
    };
    filesystem.completeMultipartUpload = () => {
      completeCalled = true;
      return Promise.resolve({ message: "completed" });
    };
    filesystem.abortMultipartUpload = (uploadId) => {
      abortedUploadIds.push(uploadId);
      return Promise.resolve({ message: "aborted" });
    };

    try {
      await expect(filesystem.writeBinary("/tmp/large.bin", file)).rejects.toThrow(
        "changed during upload",
      );
    } finally {
      openSpy.mockRestore();
    }
    expect(completeCalled).toBe(false);
    expect(abortedUploadIds).toEqual(["upload-append"]);
  });
});

describe("multipartChunkSize", () => {
  const MiB = 1024 * 1024;

  it("keeps 5 MiB parts while the upload fits in 10,000 parts", () => {
    expect(multipartChunkSize(11 * MiB)).toBe(5 * MiB);
    expect(multipartChunkSize(10000 * 5 * MiB)).toBe(5 * MiB);
  });

  it("grows parts so a file over 50,000 MiB still fits in 10,000 parts", () => {
    const size = 50 * 1024 * MiB + 1;
    const chunk = multipartChunkSize(size);
    expect(chunk % MiB).toBe(0);
    expect(Math.ceil(size / chunk)).toBeLessThanOrEqual(10000);
    expect(chunk).toBe(6 * MiB);
  });
});
