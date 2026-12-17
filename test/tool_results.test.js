'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createProxyPipeline } = require('../src/proxy.js');
const { createMockStreams, collectLines } = require('./helpers.js');

function replay(t, frames) {
  const { stdin: clientIn, stdout: clientOut } = createMockStreams();
  const { stdin: childIn, stdout: childOut } = createMockStreams();
  const proxy = createProxyPipeline({ clientIn, clientOut, childIn, childOut });
  const output = collectLines(clientOut);
  proxy.start();
  t.after(() => proxy.stop());
  for (const frame of frames) childOut.write(JSON.stringify(frame) + '\n');
  return output.getJson();
}

for (const state of ['completed', 'failed', 'cancelled']) {
  test(`background eval closes once with its ${state} result, even across the detach race`, t => {
    const call = { toolName: 'eval', toolCallId: 'compare' };
    const start = { ...call, type: 'tool_execution_start', args: { code: 'compare()' } };
    const result = state => ({
      content: [{ type: 'text', text: state === 'running' ? 'backgrounded' : 'comparison output' }],
      details: { async: { state, jobId: 'compare-both', type: 'eval' } }
    });
    const detach = { ...call, type: 'tool_execution_end', result: result('running'), isError: false };
    const finish = { ...call, type: 'tool_execution_update', partialResult: result(state) };
    for (const pair of [[detach, finish], [finish, detach]]) {
      const frames = replay(t, [start, ...pair]);
      assert.equal(frames.filter(f => f.type === 'tool_execution_end').length, 1);
      const last = frames.at(-1);
      assert.equal(last.type, 'tool_execution_end');
      assert.equal(last.toolCallId, call.toolCallId);
      assert.deepEqual(last.result, finish.partialResult);
      assert.equal(last.isError, state !== 'completed');
    }
  });
}

test('read preview survives source cleanup and uses the returned bytes, not a changed file', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omp-t3-preview-'));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const source = path.join(dir, 'grade.jpg');
  fs.writeFileSync(source, 'replaced');
  const image = { type: 'image', mimeType: 'image/jpeg', data: '/9j/2Q==' };
  const call = { toolName: 'read', toolCallId: 'preview' };
  const start = { ...call, type: 'tool_execution_start', args: { path: source, raw: true } };
  const end = { ...call, type: 'tool_execution_end', result: { content: [image] } };
  const frames = replay(t, [start, end]);
  fs.unlinkSync(source);
  const preview = frames.at(-1).args ?? frames[0].args;
  assert.equal(preview.raw, true);
  assert.deepEqual(fs.readFileSync(preview.path), Buffer.from(image.data, 'base64'));
  assert.deepEqual(frames.at(-1).result, end.result);
  assert.deepEqual(replay(t, [start, { ...end, isError: true }]), [start, { ...end, isError: true }]);
});
