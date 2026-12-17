'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { atomicWriteFileSync, ompAgentDir } = require('./frames.js');

const extensions = new Map([
  ['image/jpeg', 'jpg'], ['image/png', 'png'], ['image/webp', 'webp'], ['image/gif', 'gif']
]);

function previewPath(image) {
  const ext = extensions.get(image?.mimeType);
  if (!ext || typeof image.data !== 'string' || !image.data) return;
  const blob = /^blob:sha256:([a-f0-9]{64})$/.exec(image.data);
  if (blob) {
    const file = path.join(ompAgentDir(), 'blobs', `${blob[1]}.${ext}`);
    return fs.existsSync(file) ? file : undefined;
  }
  if (/[^A-Za-z0-9+/=]/.test(image.data)) return;
  const bytes = Buffer.from(image.data, 'base64');
  if (!bytes.length) return;
  const hash = crypto.createHash('sha256').update(bytes).digest('hex');
  const dir = path.join(ompAgentDir(), 'omp-t3-previews');
  const file = path.join(dir, `${hash}.${ext}`);
  if (!fs.existsSync(file)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    atomicWriteFileSync(file, bytes);
  }
  return file;
}

function createToolTranslator() {
  const reads = new Map();
  const finished = new Set();

  function translate(line) {
    if (!line.includes('"tool_execution_') || (!line.includes('"read"') && !line.includes('"eval"'))) return line;
    let frame;
    try {
      frame = JSON.parse(line);
    } catch {
      return line;
    }
    const { toolCallId: id, toolName, type, result, partialResult } = frame;
    if (!id) return line;
    if (toolName === 'read') {
      if (type === 'tool_execution_start') reads.set(id, frame.args);
      if (type !== 'tool_execution_end') return line;
      const args = frame.args ?? reads.get(id);
      reads.delete(id);
      if (frame.isError || !Array.isArray(result?.content)) return line;
      const image = result.content.find(part => part?.type === 'image');
      if (!image) return line;
      // T3 derives viewedImagePath from the end frame's args, not image data.
      try {
        const file = previewPath(image);
        if (file) return JSON.stringify({ ...frame, args: { ...args, path: file } });
      } catch (err) {
        console.error(`[omp-t3] Could not persist image preview: ${err.code}`);
      }
      return line;
    }
    if (toolName !== 'eval') return line;
    // OMP ends the foreground invocation on detach, then publishes the actual
    // result as an update. Pi interprets every update as running, even a late one.
    if (type !== 'tool_execution_end' && type !== 'tool_execution_update') return line;
    if (finished.has(id)) return null;
    if (type === 'tool_execution_end' && result?.details?.async?.state === 'running' && !frame.isError) {
      delete frame.result;
      return JSON.stringify({ ...frame, type: 'tool_execution_update', partialResult: result });
    }
    const state = partialResult?.details?.async?.state;
    if (type === 'tool_execution_update' && ['completed', 'failed', 'cancelled'].includes(state)) {
      finished.add(id);
      delete frame.partialResult;
      return JSON.stringify({ ...frame, type: 'tool_execution_end', result: partialResult, isError: state !== 'completed' });
    }
    return line;
  }

  return { translate, clear() { reads.clear(); finished.clear(); } };
}

module.exports = { createToolTranslator };
