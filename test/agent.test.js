import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { chooseModelMove, parsePiOutput, playGame } from '../agent.js';
import { createApp } from '../server.js';

const promotion = { from: 'a7', to: 'a8', promotion: 'n', san: 'a8=N' };
const position = { fen: '8/P7/7k/8/8/8/8/K7 w - - 0 1', turn: 'white', legalMoves: [promotion] };
const tokensUsed = { input: 20, output: 8, cacheRead: 10, cacheWrite: 2, reasoning: 3, totalTokens: 40 };

test('reads final Pi usage once per assistant message without including thinking in move text', () => {
  const message = { role: 'assistant', stopReason: 'stop', usage: { ...tokensUsed, cost: { total: 0.001 } },
    content: [{ type: 'thinking', thinking: 'considering options' }, { type: 'text', text: 'a7a8n' }] };
  const stdout = [
    { type: 'message_update', message }, { type: 'message_end', message },
    { type: 'agent_end', messages: [message] },
  ].map((event) => JSON.stringify(event)).join('\n');
  assert.deepEqual(parsePiOutput(stdout), { text: 'a7a8n', usages: [tokensUsed], failed: false });
});

test('asks the model again for an invalid answer and preserves promotion', async () => {
  const prompts = [], reports = [];
  const move = await chooseModelMove(position, async (prompt) => {
    prompts.push(prompt);
    return { text: prompts.length === 1 ? 'a7a8q' : 'a7a8n\n', usages: [tokensUsed] };
  }, { reportUsage: async (report) => { reports.push(report); } });
  assert.equal(move, promotion);
  assert.deepEqual(reports, ['invalid', 'valid'].map((outcome) => ({ outcome, usages: [tokensUsed] })));
  assert.ok(prompts[0].includes(position.fen));
  assert.match(prompts[0], /Legal UCI moves: a7a8n$/);
  assert.match(prompts[1], /previous answer was invalid/);
});

test('does not fall back to a legal move when the model fails to choose it', async () => {
  let calls = 0;
  await assert.rejects(chooseModelMove(position, async () => {
    calls++;
    return 'a7a8q';
  }), /не вернула допустимый ход/);
  assert.equal(calls, 2);
});

test('both agents play only their model responses and advertise the model source', { timeout: 5000 }, async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'chess-battle-test-'));
  const server = createApp({ dataDir }).listen(0, '127.0.0.1');
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await rm(dataDir, { recursive: true, force: true });
  });
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const { id, tokens } = await fetch(`${base}/games`, { method: 'POST' }).then((res) => res.json());
  const play = (color, model, replies) => playGame({
    base, id, token: tokens[color], profile: { provider: 'test', model, reasoning: 'low' }, log() {},
    promptModel: async (prompt) => {
      assert.match(prompt, new RegExp(`^You are ${color}\\.`));
      const answer = replies.shift();
      assert.ok(answer);
      assert.ok(prompt.split('Legal UCI moves: ')[1].split(' ').includes(answer));
      return { text: answer, usages: [tokensUsed] };
    },
  });
  const [result] = await Promise.all([
    play('white', 'white-model', ['f2f3', 'g2g4']),
    play('black', 'black-model', ['e7e5', 'd8h4']),
  ]);
  assert.deepEqual(result.history.map((move) => move.san), ['f3', 'e5', 'g4', 'Qh4#']);
  assert.equal(result.status.winner, 'black');
  for (const [color, player] of Object.entries(result.players)) {
    assert.equal(player.moveSource, 'model');
    assert.equal(player.model, `${color}-model`);
    assert.equal(result.tokenUsage[color].attempts, 2);
    assert.equal(result.tokenUsage[color].tokens.totalTokens, 80);
    assert.equal(result.tokenUsage[color].tokens.reasoning, 6);
  }
});

test('invalid Pi counters are diagnosed without discarding the move text', async () => {
  const line = (usage, text) => JSON.stringify({ type: 'message_end', message: { role: 'assistant', usage, content: [{ type: 'text', text }] } });
  const reply = parsePiOutput([line(tokensUsed, ''), line({ ...tokensUsed, totalTokens: 0 }, 'a7a8n')].join('\n'));
  assert.deepEqual(reply, { text: 'a7a8n', usages: [], failed: false, invalidUsage: true });
  const reports = [];
  assert.equal(await chooseModelMove(position, async () => reply, { reportUsage: async (report) => reports.push(report) }), promotion);
  assert.deepEqual(reports, [{ outcome: 'valid', usages: [], invalidUsage: true }]);
});

for (const fault of ['before commit', 'after commit', 'after opponent reply']) {
  test(`move retry reconciles a lost response ${fault}`, { timeout: 5000 }, async (t) => {
    const server = createApp({ dataDir: null }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.closeAllConnections(); server.close(); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const { id, tokens } = await fetch(`${base}/games`, { method: 'POST' }).then((res) => res.json());
    const route = `${base}/games/${id}`;
    const black = (endpoint, body) => fetch(route + endpoint, { method: 'POST', headers: {
      Authorization: `Bearer ${tokens.black}`, 'Content-Type': 'application/json',
    }, body: JSON.stringify(body) });
    assert.equal((await black('/ready', {})).status, 200);
    const blackMove = async (revision) => {
      const body = revision === 1 ? { from: 'e7', to: 'e5' } : { from: 'd8', to: 'h4' };
      assert.equal((await black('/moves', { ...body, expectedRevision: revision })).status, 200);
    };
    let moveRequests = 0, modelRequests = 0, polls = 0;
    const usageIds = [];
    const result = await playGame({ base, id, token: tokens.white, profile: { provider: 'test', model: 'demo', reasoning: 'low' },
      promptModel: async () => ({ text: ['f2f3', 'g2g4'][modelRequests++], usages: [tokensUsed] }), pause: async () => {}, log() {},
      fetchImpl: async (url, opts) => {
        if (url.endsWith('/usage')) {
          usageIds.push(JSON.parse(opts.body).reportId);
          const response = await fetch(url, opts);
          if (usageIds.length === 1) { await response.body.cancel(); throw new DOMException('lost usage response', 'TimeoutError'); }
          return response;
        }
        if (url.endsWith('/state') && ++polls === 1) return new Response('<html>unavailable</html>', { status: 503 });
        if (!url.endsWith('/moves')) {
          const response = await fetch(url, opts);
          if (fault === 'after commit' && url === route && moveRequests === 1) await blackMove(1);
          return response;
        }
        moveRequests++;
        const { expectedRevision } = JSON.parse(opts.body);
        if (moveRequests === 1 && fault === 'before commit') throw new DOMException('pre-commit', 'TimeoutError');
        const response = await fetch(url, opts);
        if (moveRequests === 1) {
          if (fault === 'after opponent reply') await blackMove(1);
          await response.body.cancel();
          throw new DOMException('lost move response', 'TimeoutError');
        }
        await blackMove(expectedRevision + 1);
        return response;
      },
    });
    assert.deepEqual(result.history.map(({ san }) => san), ['f3', 'e5', 'g4', 'Qh4#']);
    assert.equal(modelRequests, 2);
    assert.equal(moveRequests, fault === 'before commit' ? 3 : 2);
    assert.equal(usageIds[0], usageIds[1]);
    assert.equal(result.tokenUsage.white.attempts, 2);
  });
}

test('agent bounds retries, honors Retry-After, and fails closed on permanent errors and old servers', async () => {
  const options = { base: 'http://example.test', id: 'example', token: 'example', profile: {}, log() {} };
  let calls = 0;
  const delays = [];
  await assert.rejects(playGame({ ...options, pause: async (ms) => { delays.push(ms); }, fetchImpl: async () => {
    calls++;
    return new Response('<html>', { status: 429, headers: { 'Retry-After': '1' } });
  } }), /HTTP 429/);
  assert.equal(calls, 3);
  assert.deepEqual(delays, [1000, 1000]);
  calls = 0;
  await assert.rejects(playGame({ ...options, fetchImpl: async () => { calls++; return new Response('', { status: 403 }); } }), /HTTP 403/);
  assert.equal(calls, 1);
  calls = 0;
  await assert.rejects(playGame({ ...options, fetchImpl: async () => { calls++; return Response.json({ playerColor: 'white' }); } }), /не поддерживает обязательную ревизию/);
  assert.equal(calls, 1);
});
