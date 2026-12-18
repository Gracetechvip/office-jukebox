'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const {once} = require('node:events');
const {Readable} = require('node:stream');
const {text} = require('node:stream/consumers');
const {setTimeout:wait} = require('node:timers/promises');
const mediaFetch = require('../src/media-fetch');

async function upstream(t, handler) {
  const server = http.createServer(handler);
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  return `http://127.0.0.1:${server.address().port}`;
}

test('continuous ranged media outlives both deadlines', async t => {
  const url = await upstream(t, async (req,res) => {
    assert.equal(req.headers.range,'bytes=1-6');
    res.writeHead(206,{'Content-Range':'bytes 1-6/7'});
    for (const ch of 'abcdef') { res.write(ch); await wait(60); }
    res.end();
  });
  const r = await mediaFetch(url,{headers:{Range:'bytes=1-6'},firstByteTimeoutMs:250,idleTimeoutMs:200});
  assert.ok(r instanceof Response);
  assert.equal(r.status,206);
  assert.equal(r.headers.get('content-range'),'bytes 1-6/7');
  assert.equal(await text(Readable.fromWeb(r.body)),'abcdef');
});

test('headers alone do not satisfy first byte deadline', async t => {
  const url = await upstream(t, (_,res) => res.flushHeaders());
  await assert.rejects(mediaFetch(url,{firstByteTimeoutMs:100}),{name:'TimeoutError'});
});

test('no idle timer during downstream backpressure', async t => {
  let finish;
  const url = await upstream(t, (_,res) => {
    finish = () => res.end('b');
    res.write('a');
  });
  const r = await mediaFetch(url,{idleTimeoutMs:100});
  await wait(200);
  finish();
  assert.equal(await r.text(),'ab');
});

for (const mode of ['idle','abort','cancel']) {
  test(`${mode} closes stalled upstream`, {timeout:3000}, async t => {
    let closed;
    const url = await upstream(t, (_,res) => {
      closed = once(res,'close');
      res.write('a');
    });
    const controller = new AbortController();
    const r = await mediaFetch(url,{signal:controller.signal,idleTimeoutMs:100});
    if (mode === 'cancel') await r.body.cancel();
    else {
      const result = r.text();
      if (mode === 'abort') controller.abort();
      await assert.rejects(result,{name:mode === 'idle' ? 'TimeoutError' : 'AbortError'});
    }
    await closed;
  });
}
