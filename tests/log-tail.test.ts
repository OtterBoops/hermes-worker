import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LogTail } from "../src/wait.js";

interface Sink {
  chunks: string[];
  write(chunk: string): boolean;
}

const fakeSink = (): Sink => ({
  chunks: [],
  write(chunk: string) {
    this.chunks.push(chunk);
    return true;
  },
});

const asStream = (sink: Sink): NodeJS.WriteStream => sink as unknown as NodeJS.WriteStream;

const tmpDir = (t: test.TestContext): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hermes-log-tail-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test("a truncated trailing codepoint is flushed to the pump's stream, not stdout", (t) => {
  const file = path.join(tmpDir(t), "run.log");
  fs.writeFileSync(file, Buffer.concat([Buffer.from("hello "), Buffer.from([0xe2, 0x82])]));

  const sink = fakeSink();
  const tail = new LogTail(file);
  tail.pump(asStream(sink));

  assert.equal(sink.chunks.join(""), "hello ", "the incomplete codepoint is held back by the decoder");

  tail.close();
  assert.equal(sink.chunks.join(""), "hello \uFFFD", "close() flushes the held bytes to the same sink");
});

test("a complete file pumps its full text and close() appends nothing", (t) => {
  const file = path.join(tmpDir(t), "run.log");
  fs.writeFileSync(file, "complete line\n");

  const sink = fakeSink();
  const tail = new LogTail(file);
  tail.pump(asStream(sink));

  assert.equal(sink.chunks.join(""), "complete line\n");
  const pumped = sink.chunks.length;

  tail.close();
  assert.equal(sink.chunks.length, pumped, "no trailing bytes means no extra write");
  assert.equal(sink.chunks.join(""), "complete line\n");
});

test("pump and close on a missing file do not throw", (t) => {
  const file = path.join(tmpDir(t), "absent.log");

  const sink = fakeSink();
  const tail = new LogTail(file);

  assert.doesNotThrow(() => {
    tail.pump(asStream(sink));
    tail.close();
  });
  assert.deepEqual(sink.chunks, []);
});
