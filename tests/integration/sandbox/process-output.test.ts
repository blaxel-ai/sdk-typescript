import { describe, it, expect, afterAll, beforeAll } from 'vitest'
import { SandboxInstance } from "@blaxel/core"
import { uniqueName, defaultImage, defaultLabels, defaultRegion } from './helpers.js'

// 300,000 bytes on stdout: well past the 64 KB a process response inlines.
const LINES = 3000
const COMMAND = `i=0; while [ $i -lt ${LINES} ]; do printf '%099d\\n' $i; i=$((i+1)); done`
const expected = Array.from({ length: LINES }, (_, i) => `${String(i).padStart(99, "0")}\n`).join("")

describe('Sandbox process output past 64 KB', () => {
  let sandbox: SandboxInstance
  const sandboxName = uniqueName("process-output")

  beforeAll(async () => {
    sandbox = await SandboxInstance.create({
      name: sandboxName,
      image: defaultImage,
      region: defaultRegion,
      memory: 2048,
      labels: defaultLabels,
    })
  })

  afterAll(async () => {
    try {
      await SandboxInstance.delete(sandboxName)
    } catch {
      // Ignore
    }
  })

  it('exec then wait returns the whole stdout', async () => {
    const { pid } = await sandbox.process.exec({ command: COMMAND })
    const done = await sandbox.process.wait(pid)
    expect(done.stdout.length).toBe(expected.length)
    expect(done.stdout).toBe(expected)
  })

  it('exec with waitForCompletion returns the whole stdout', async () => {
    const result = await sandbox.process.exec({ command: COMMAND, waitForCompletion: true })
    expect(result.stdout).toBe(expected)
  })

  it('readOutput reads the output in pieces at absolute offsets', async () => {
    const { pid } = await sandbox.process.exec({ command: COMMAND, waitForCompletion: true })
    const chunks: Uint8Array[] = []
    let offset = 0
    for (;;) {
      const range = await sandbox.process.readOutput(pid, { offset, limit: 64 * 1024 })
      expect(range.offset).toBe(offset)
      chunks.push(range.data)
      offset = range.offset + range.data.length
      if (range.status !== "running" && offset >= range.size) break
    }
    expect(Buffer.concat(chunks).toString()).toBe(expected)
  })

  it('fs.readStream streams a file and a range of it', async () => {
    await sandbox.process.exec({ command: `${COMMAND} > /tmp/output.txt`, waitForCompletion: true })

    const whole = await new Response(await sandbox.fs.readStream("/tmp/output.txt")).text()
    expect(whole).toBe(expected)

    const range = await new Response(await sandbox.fs.readStream("/tmp/output.txt", { offset: 100, length: 100 })).text()
    expect(range).toBe(expected.slice(100, 200))
  })
})
