import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Chess } from 'chess.js';
import { createApp, gameStatus, snapshot } from '../server.js';
import { playGame } from '../agent.js';

const recordFile = (dir, id) => path.join(dir, 'games', `${createHash('sha256').update(id).digest('hex')}.json`);
const readRecord = (dir, id) => JSON.parse(readFileSync(recordFile(dir, id), 'utf8'));
function asLegacy(dir, record) {
  writeFileSync(path.join(dir, 'games.json'), JSON.stringify([record]));
  rmSync(recordFile(dir, record.id));
}

async function server(t, dataDir = null, { autoReady = true, rules } = {}) {
  const instance = createApp({ dataDir }).listen(0, '127.0.0.1');
  await new Promise((resolve) => instance.once('listening', resolve));
  t.after(() => { instance.closeAllConnections(); instance.close(); });
  const base = `http://127.0.0.1:${instance.address().port}`;
  async function request(route, { method = 'GET', token, body, headers = {} } = {}) {
    const response = await fetch(base + route, {
      method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, body: await response.json() };
  }
  const created = await request('/games', { method: 'POST', body: rules ? { rules } : undefined });
  assert.equal(created.status, 201);
  const game = created.body;
  const route = `/games/${game.id}`;
  const move = async (color, from, to, promotion, expectedRevision) => request(route + '/moves', { method: 'POST', token: game.tokens[color],
    body: { from, to, promotion, expectedRevision: expectedRevision ?? (await request(route + '/state')).body.revision } });
  async function play(moves) {
    let result;
    for (let i = 0; i < moves.length; i++) {
      const [from, to, promotion] = moves[i].split(' ');
      result = await move(i % 2 ? 'black' : 'white', from, to, promotion);
      assert.equal(result.status, 200, JSON.stringify(result.body));
    }
    return result.body;
  }
  const ready = (color, body) => request(route + '/ready', { method: 'POST', token: game.tokens[color], body });
  if (autoReady) {
    assert.equal((await ready('white')).status, 200);
    assert.equal((await ready('black')).body.status.state, 'active');
  }
  return { base, request, game, route, move, play, ready };
}

test('creation, content negotiation, separate credentials, e4/e5 and immutable rejections', async (t) => {
  const { base, request, game, route, move } = await server(t);
  assert.notEqual(game.tokens.white, game.tokens.black);
  assert.equal(new URL(game.views.black).search, '?view=black');
  const initial = (await request(route)).body;
  assert.equal(initial.legalMoves.length, 20);
  assert.equal(initial.turn, 'white');
  assert.equal(initial.revision, 0);
  assert.equal(initial.clock.elapsedMs, null);
  assert.equal(JSON.stringify(initial).includes(game.tokens.white), false);
  assert.equal((await fetch(base + route, { headers: { Accept: 'text/html,application/xhtml+xml' } })).headers.get('content-type').includes('text/html'), true);
  assert.equal((await request('/games/missing')).status, 404);
  assert.equal((await request(route + '/moves', { method: 'POST', body: { from: 'e2', to: 'e4' } })).status, 401);
  assert.equal((await request(route + '/moves', { method: 'POST', token: 'wrong', body: { from: 'e2', to: 'e4' } })).status, 403);
  const other = (await request('/games', { method: 'POST' })).body;
  assert.equal((await request(route + '/moves', { method: 'POST', token: other.tokens.white, body: { from: 'e2', to: 'e4' } })).status, 403);
  assert.equal((await move('white', 'e2', 'e5')).body.error.code, 'ILLEGAL_MOVE');
  assert.equal((await move('white', 'e2', 'e4', 'q')).body.error.code, 'ILLEGAL_MOVE');
  assert.equal((await move('white', 'e7', 'e5')).body.error.code, 'ILLEGAL_MOVE');
  assert.equal((await move('white', 'z9', 'e4')).status, 400);
  assert.equal((await move('white', ['e2'], 'e4')).status, 400);
  assert.equal((await move('white', 'e2', { square: 'e4' })).status, 400);
  assert.deepEqual((await request(route)).body, initial);
  assert.equal((await move('white', 'e2', 'e4')).body.turn, 'black');
  const afterE4 = (await request(route)).body;
  const rejected = await move('white', 'd2', 'd4');
  assert.equal(rejected.status, 409);
  assert.equal(rejected.body.error.code, 'NOT_YOUR_TURN');
  assert.deepEqual((await request(route)).body, afterE4);
  const e5 = await move('black', 'e7', 'e5');
  assert.equal(e5.body.turn, 'white');
  assert.deepEqual(e5.body.history.map((m) => m.san), ['e4', 'e5']);
});

async function observe(t, base, route) {
  const controller = new AbortController();
  t.after(() => controller.abort());
  const response = await fetch(base + route + '/events', { signal: controller.signal });
  assert.match(response.headers.get('content-type'), /^text\/event-stream/);
  const reader = response.body.getReader();
  let buffer = '';
  async function nextState() {
    while (true) {
      const end = buffer.indexOf('\n\n');
      if (end >= 0) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const data = frame.split('\n').find((line) => line.startsWith('data: '));
        if (data) return JSON.parse(data.slice(6));
      } else {
        const chunk = await reader.read();
        if (chunk.done) throw new Error('SSE closed');
        buffer += new TextDecoder().decode(chunk.value);
      }
    }
  }
  return { nextState, controller };
}

test('SSE sends initial snapshot, broadcasts, and resynchronizes after reconnect', async (t) => {
  const { base, route, move } = await server(t);
  const { nextState, controller } = await observe(t, base, route);
  assert.equal((await nextState()).revision, 0);
  await move('white', 'e2', 'e4');
  assert.equal((await nextState()).revision, 1);
  controller.abort();
  await move('black', 'e7', 'e5');
  const reconnect = new AbortController();
  t.after(() => reconnect.abort());
  const resumed = await fetch(base + route + '/events', { headers: { 'Last-Event-ID': '0' }, signal: reconnect.signal });
  const text = new TextDecoder().decode((await resumed.body.getReader().read()).value);
  assert.match(text, /"revision":2/);
});

test('both players must be ready before an untimed match can start', { timeout: 5000 }, async (t) => {
  const { base, route, request, ready, move } = await server(t, null, { autoReady: false });
  const { nextState } = await observe(t, base, route);
  assert.equal((await nextState()).status.state, 'waiting');
  assert.equal((await move('white', 'e2', 'e4')).body.error.code, 'NOT_STARTED');
  assert.equal((await request(route + '/ready', { method: 'POST', token: 'wrong' })).status, 403);
  assert.equal((await ready('white')).body.status.state, 'waiting');
  assert.deepEqual((await nextState()).clock.ready, { white: true, black: false });
  assert.equal((await ready('white')).body.status.state, 'waiting');
  const { playerColor, ...started } = (await ready('black')).body;
  assert.equal(started.status.state, 'active');
  assert.deepEqual(started.clock, { ready: { white: true, black: true }, elapsedMs: null });
  assert.deepEqual(await nextState(), started);
  assert.deepEqual((await ready('black')).body, { ...started, playerColor });
  assert.equal((await move('white', 'e2', 'e4')).status, 200);
  assert.equal((await nextState()).revision, 1);
});

test('a saved match with an expired legacy deadline can continue', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-chess-expired-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const first = await server(t, dir);
  await first.move('white', 'e2', 'e4');
  const { startedAt, ...record } = readRecord(dir, first.game.id);
  const deadlineAt = startedAt - 1000;
  asLegacy(dir, { ...record, deadlineAt, durationMs: 300_000 });

  const restored = await server(t, dir, { autoReady: false });
  assert.equal((await restored.request(first.route)).body.status.state, 'active');
  const next = await restored.request(first.route + '/moves', { method: 'POST', token: first.game.tokens.black, body: { from: 'e7', to: 'e5', expectedRevision: 1 } });
  assert.equal(next.status, 200);
  assert.equal(next.body.revision, 2);
});

test('player profiles follow token colors, stream to viewers and survive restart', { timeout: 5000 }, async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-chess-players-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { base, route, ready, request } = await server(t, dir, { autoReady: false });
  const { nextState } = await observe(t, base, route);
  assert.deepEqual((await nextState()).players, { white: null, black: null });
  assert.equal((await ready('white', { model: '<script>' })).body.error.code, 'INVALID_PLAYER_PROFILE');
  assert.equal((await request(route)).body.clock.ready.white, false);
  const white = { provider: 'openai-codex', model: 'gpt-6.2-sol', reasoning: 'medium', moveSource: 'local' };
  const black = { provider: 'anthropic', model: 'claude-opus', reasoning: 'high' };
  await ready('white', { ...white, color: 'black', secret: 'not-public' });
  assert.deepEqual((await nextState()).players, { white, black: null });
  await ready('black', black);
  assert.deepEqual((await nextState()).players, { white, black });
  assert.equal((await ready('white', { reasoning: 'low' })).body.error.code, 'PROFILE_CONFLICT');
  const repeated = (await ready('white', white)).body;
  assert.deepEqual(repeated.clock.ready, { white: true, black: true });
  assert.deepEqual(repeated.players, { white, black });
  const restarted = await server(t, dir, { autoReady: false });
  assert.deepEqual((await restarted.request(route)).body.players, { white, black });
});

test('an old saved match accepts profiles and streams new moves without starting a clock', { timeout: 5000 }, async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-chess-untimed-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const first = await server(t, dir);
  await first.move('white', 'e2', 'e4');
  const { id, hashes, moves } = readRecord(dir, first.game.id);
  asLegacy(dir, { id, hashes, moves });

  const { base, request } = await server(t, dir, { autoReady: false });
  const { nextState } = await observe(t, base, first.route);
  const initial = await nextState();
  assert.equal(initial.status.state, 'active');
  assert.equal(initial.revision, 1);
  for (const color of ['white', 'black']) {
    const model = `model-${color}`;
    const result = await request(first.route + '/ready', { method: 'POST', token: first.game.tokens[color], body: { provider: 'test', model, reasoning: 'low', moveSource: 'model' } });
    assert.equal(result.status, 200);
    const state = await nextState();
    assert.equal(state.players[color].model, model);
  }
  const result = await request(first.route + '/moves', { method: 'POST', token: first.game.tokens.black, body: { from: 'e7', to: 'e5', expectedRevision: 1 } });
  assert.equal(result.status, 200);
  assert.equal((await nextState()).history.at(-1).san, 'e5');
  const restarted = await server(t, dir, { autoReady: false });
  const restored = (await restarted.request(first.route)).body;
  assert.equal(restored.status.state, 'active');
  assert.equal(restored.revision, 2);
});

test('model agents can join an active game with no registered profiles and finish a mate', { timeout: 5000 }, async (t) => {
  const { base, game, play } = await server(t);
  await play(['f2 f3', 'e7 e5', 'g2 g4']);
  const states = await Promise.all(['white', 'black'].map((color) => playGame({
    base, id: game.id, token: game.tokens[color], log: () => {},
    profile: { provider: 'test', model: color, reasoning: 'low' },
    promptModel: async () => {
      assert.equal(color, 'black');
      return 'd8h4';
    },
  })));
  for (const state of states) {
    assert.equal(state.status.state, 'checkmate');
    assert.equal(state.status.winner, 'black');
    assert.equal(state.history.at(-1).san, 'Qh4#');
  }
});

test('token reports are authenticated, deduplicated and persisted even after the result', async (t) => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'chess-usage-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const { request, game, route, ready, play, base } = await server(t, dataDir);
  for (const color of ['white', 'black']) await ready(color, { provider: 'test', model: color, reasoning: 'low', moveSource: 'model' });
  await play(['f2 f3', 'e7 e5', 'g2 g4', 'd8 h4']);
  const { nextState } = await observe(t, base, route);
  const before = await nextState();
  const body = { reportId: 'aa4a9e31-3bb1-45b7-9808-2c823b570852', outcome: 'invalid', usages: [
    { input: 5, output: 3, reasoning: 1, cacheRead: 2, cacheWrite: 0, totalTokens: 10 },
    { input: 4, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 7 },
  ] };
  const report = (token, payload = body) => request(route + '/usage', { method: 'POST', token, body: payload });
  assert.equal((await report('wrong')).status, 403);
  for (const invalid of [{ reasoning: 4 }, { reasoning: -1 }, { reasoning: null }, { reasoning: '1' }, { totalTokens: 0 }]) {
    assert.equal((await report(game.tokens.black, { ...body, usages: [body.usages[1], { ...body.usages[0], ...invalid }] })).status, 400);
  }
  assert.equal((await request(route)).body.tokenUsage.black.attempts, 0);
  assert.deepEqual((await report(game.tokens.white)).body, { recorded: true });
  const updated = await nextState();
  assert.equal(updated.revision, before.revision);
  assert.equal(updated.stateVersion, before.stateVersion + 1);
  assert.equal(updated.tokenUsage.white.attempts, 1);
  assert.deepEqual((await report(game.tokens.white)).body, { recorded: false });
  assert.deepEqual((await report(game.tokens.black, { ...body, outcome: 'error', usages: [] })).body, { recorded: true });
  const { body: state } = await request(route);
  assert.equal(state.revision, 4);
  assert.equal(state.status.state, 'checkmate');
  assert.equal(state.tokenUsage.white.attempts, 1);
  assert.equal(state.tokenUsage.white.invalid, 1);
  assert.equal(state.tokenUsage.white.tokens.totalTokens, 17);
  assert.equal(state.tokenUsage.white.messages, 2);
  assert.equal(state.tokenUsage.white.reported.reasoning, 1);
  assert.equal(state.tokenUsage.black.withUsage, 0);
  assert.deepEqual(state.tokenUsage.black.tokens, {});
  const restarted = await server(t, dataDir);
  assert.deepEqual((await restarted.request(route)).body.tokenUsage, state.tokenUsage);
});

test('simultaneous white requests commit only once', async (t) => {
  const { move, request, route } = await server(t);
  const results = await Promise.all([move('white', 'e2', 'e4', undefined, 0), move('white', 'd2', 'd4', undefined, 0)]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  assert.equal((await request(route)).body.revision, 1);
});

test('kingside and queenside castling for both colors', async (t) => {
  const kingside = await server(t);
  const state = await kingside.play(['e2 e4', 'e7 e5', 'g1 f3', 'b8 c6', 'f1 c4', 'g8 f6', 'e1 g1', 'f8 c5', 'd2 d3', 'e8 g8']);
  const chess = new Chess(state.fen);
  assert.equal(chess.get('f1').type, 'r');
  assert.equal(chess.get('f8').type, 'r');
  assert.equal(chess.get('g1').type, 'k');
  assert.equal(chess.get('g8').type, 'k');
  assert.equal(state.history.at(-1).flags, 'k');
  const queenside = await server(t);
  const other = await queenside.play(['d2 d4', 'd7 d5', 'b1 c3', 'b8 c6', 'c1 f4', 'c8 f5', 'd1 d2', 'd8 d7', 'e1 c1', 'e8 c8']);
  assert.equal(new Chess(other.fen).get('d8').type, 'r');
  assert.equal(other.history.at(-1).flags, 'q');
});

test('en passant and explicit underpromotion', async (t) => {
  const ep = await server(t);
  const state = await ep.play(['e2 e4', 'a7 a6', 'e4 e5', 'd7 d5', 'e5 d6']);
  assert.equal(state.history.at(-1).flags, 'e');
  assert.equal(new Chess(state.fen).get('d5'), undefined);
  const promotion = await server(t);
  const before = await promotion.play(['a2 a4', 'h7 h5', 'a4 a5', 'h5 h4', 'a5 a6', 'h4 h3', 'a6 b7', 'h3 g2']);
  assert.equal((await promotion.move('white', 'b7', 'a8')).body.error.code, 'PROMOTION_REQUIRED');
  assert.equal((await promotion.request(promotion.route)).body.fen, before.fen);
  const after = await promotion.move('white', 'b7', 'a8', 'n');
  assert.equal(after.status, 200);
  assert.equal(new Chess(after.body.fen).get('a8').type, 'n');
});

test('mate, check evasion, game-over rejection, repetition draw', async (t) => {
  const mate = await server(t);
  const state = await mate.play(['f2 f3', 'e7 e5', 'g2 g4', 'd8 h4']);
  assert.equal(state.status.state, 'checkmate');
  assert.equal(state.status.winner, 'black');
  assert.deepEqual(state.legalMoves, []);
  assert.equal((await mate.move('white', 'e2', 'e4')).body.error.code, 'GAME_OVER');
  assert.deepEqual((await mate.request(mate.route)).body, state);
  const checked = await server(t);
  await checked.play(['e2 e4', 'd7 d5', 'f1 b5']);
  assert.equal((await checked.move('black', 'a7', 'a6')).body.error.code, 'ILLEGAL_MOVE');
  const repeat = await server(t);
  const draw = await repeat.play(['g1 f3', 'g8 f6', 'f3 g1', 'f6 g8', 'g1 f3', 'g8 f6', 'f3 g1', 'f6 g8']);
  assert.equal(draw.status.reason, 'threefold_repetition');
  assert.equal((await repeat.move('white', 'e2', 'e4')).body.error.code, 'GAME_OVER');
});

test('final duration is measured from readiness to the terminal move and survives restart', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-chess-result-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const game = await server(t, dir);
  await game.play(['f2 f3', 'e7 e5', 'g2 g4']);
  const { nextState } = await observe(t, game.base, game.route);
  assert.equal((await nextState()).clock.elapsedMs, null);
  const end = (await game.move('black', 'd8', 'h4')).body;
  const record = readRecord(dir, game.game.id);
  assert.ok(Number.isInteger(record.finishedAt));
  assert.ok(Number.isInteger(record.startedAt));
  assert.equal(end.clock.elapsedMs, record.finishedAt - record.startedAt);
  assert.ok(end.clock.elapsedMs >= 0);
  assert.deepEqual(await nextState(), end);

  const restarted = await server(t, dir, { autoReady: false });
  assert.deepEqual((await restarted.request(game.route)).body, end);

  // Older saves did not record the finish time; don't guess it after reload.
  const { finishedAt, ...legacy } = record;
  asLegacy(dir, legacy);
  const older = await server(t, dir, { autoReady: false });
  const result = (await older.request(game.route)).body;
  assert.equal(result.status.winner, 'black');
  assert.equal(result.clock.elapsedMs, null);
});

test('remaining draw statuses', () => {
  assert.equal(gameStatus(new Chess('7k/5Q2/6K1/8/8/8/8/8 b - - 0 1')).reason, 'stalemate');
  assert.equal(gameStatus(new Chess('7k/8/6K1/8/8/8/8/8 w - - 0 1')).reason, 'insufficient_material');
  assert.equal(gameStatus(new Chess('7k/8/6K1/8/8/8/R7/8 w - - 100 80')).reason, 'fifty_moves');
});

test('disk persistence restores position, repetition history and token hashes', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-chess-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const first = await server(t, dir);
  const before = await first.play(['g1 f3', 'g8 f6', 'f3 g1', 'f6 g8']);
  assert.equal(readFileSync(recordFile(dir, first.game.id), 'utf8').includes(first.game.tokens.white), false);
  const second = await server(t, dir);
  const restored = (await second.request(first.route)).body;
  assert.deepEqual(restored, before);
  assert.equal(restored.revision, 4);
  for (const [i, move] of ['g1 f3', 'g8 f6', 'f3 g1', 'f6 g8'].entries()) {
    const [from, to] = move.split(' ');
    const result = await second.request(first.route + '/moves', { method: 'POST', token: first.game.tokens[i % 2 ? 'black' : 'white'], body: { from, to, expectedRevision: 4 + i } });
    assert.equal(result.status, 200);
  }
  assert.equal((await second.request(first.route)).body.status.reason, 'threefold_repetition');
});

const knightCycle = ['g1 f3', 'g8 f6', 'f3 g1', 'f6 g8'];
const modelProfile = { provider: 'test', model: 'demo', reasoning: 'low', moveSource: 'model' };

function tempData(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'chess-regression-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('a pinned en passant does not split a repeated position, even after restart', async (t) => {
  const dir = tempData(t);
  const first = await server(t, dir);
  const chess = new Chess();
  const actions = 'e4 e6 f4 Nf6 f5 exf5 e5 Be7 Nf3 O-O Bc4 Re8 Nc3 Bc5 h3 d5 Nb1 Nc6 Nc3 Nb8 Nb1 Nc6 Nc3 Nb8'
    .split(' ').map((san) => { const { from, to } = chess.move(san); return `${from} ${to}`; });
  const before = await first.play(actions.slice(0, 20));
  assert.equal(before.status.state, 'active');
  assert.equal(before.fen.split(' ')[3], '-');
  assert.deepEqual(before.history[15].after.split(' ', 4), before.history[19].after.split(' ', 4));
  const second = await server(t, dir, { autoReady: false });
  const { nextState } = await observe(t, second.base, first.route);
  assert.deepEqual(await nextState(), before);
  const send = (index, action) => {
    const [from, to] = action.split(' ');
    return second.request(first.route + '/moves', { method: 'POST', token: first.game.tokens[index % 2 ? 'black' : 'white'], body: { expectedRevision: index, from, to } });
  };
  for (const [offset, action] of actions.slice(20).entries()) {
    const accepted = await send(20 + offset, action);
    assert.equal(accepted.status, 200);
    assert.deepEqual(await nextState(), accepted.body);
  }
  const end = (await second.request(first.route)).body;
  assert.equal(end.status.reason, 'threefold_repetition');
  assert.equal(end.revision, 24);
  assert.equal((await send(24, 'a2 a3')).body.error.code, 'GAME_OVER');
});

test('a real en passant and changed castling rights keep positions distinct', () => {
  const ep = new Chess('1n2k3/3p4/8/4P3/8/8/8/1N2K3 b - - 0 1');
  ep.move('d5');
  assert.ok(ep.moves().includes('exd6'));
  const castling = new Chess('4k3/8/8/8/8/8/8/4K2R w K - 0 1');
  for (const [chess, cycle] of [[ep, ['Nc3', 'Nc6', 'Nb1', 'Nb8']], [castling, ['Rh2', 'Ke7', 'Rh1', 'Ke8']]]) {
    const start = chess.fen().split(' ', 4);
    for (const san of [...cycle, ...cycle]) chess.move(san);
    assert.notDeepEqual(chess.fen().split(' ', 4), start);
    assert.equal(gameStatus(chess).state, 'active');
    for (const san of cycle) chess.move(san);
    assert.equal(gameStatus(chess).reason, 'threefold_repetition');
  }
});

test('forced capture into insufficient material is dead, but a mating move stays available', () => {
  const dead = new Chess('k7/1P6/2N5/8/8/8/8/K7 b - - 0 1');
  assert.deepEqual(dead.moves(), ['Kxb7']);
  assert.equal(gameStatus(dead).reason, 'dead_position');
  const alive = new Chess('8/8/8/8/1b6/8/B1k5/K7 b - - 0 1');
  assert.ok(alive.moves().includes('Bc3#'));
  assert.equal(gameStatus(alive).state, 'active');
});

test('FIDE repetition is claimable at three and automatic at five; intended move is not applied', async (t) => {
  const dir = tempData(t);
  const intended = await server(t, dir, { rules: 'fide' });
  const before = await intended.play([...knightCycle, ...knightCycle.slice(0, 3)]);
  const claim = (game, color, body) => game.request(game.route + '/draw-claims', { method: 'POST', token: game.game.tokens[color], body });
  const revision = { expectedRevision: 7, reason: 'threefold_repetition' };
  assert.equal((await claim(intended, 'black', revision)).body.error.code, 'DRAW_CLAIM_REJECTED');
  assert.equal((await claim(intended, 'white', revision)).body.error.code, 'NOT_YOUR_TURN');
  assert.equal((await claim(intended, 'black', { ...revision, move: { from: 'f6', to: 'f5' } })).status, 422);
  const result = await claim(intended, 'black', { ...revision, move: { from: 'f6', to: 'g8' } });
  assert.equal(result.body.status.reason, 'threefold_repetition');
  assert.equal(result.body.revision, 7);
  assert.equal(result.body.fen, before.fen);
  assert.deepEqual(result.body.history, before.history);
  const restored = await server(t, dir, { autoReady: false });
  assert.deepEqual((await restored.request(intended.route)).body, result.body);
  const current = await server(t, null, { rules: 'fide' });
  assert.equal((await current.play([...knightCycle, ...knightCycle])).status.state, 'active');
  assert.equal((await claim(current, 'white', { ...revision, expectedRevision: 8 })).body.status.reason, 'threefold_repetition');
  const auto = await server(t, null, { rules: 'fide' });
  for (const [i, action] of [...knightCycle, ...knightCycle, ...knightCycle, ...knightCycle].entries()) {
    const played = await auto.move(i % 2 ? 'black' : 'white', ...action.split(' '));
    assert.equal(played.body.status.state, i < 15 ? 'active' : 'draw');
    if (i === 15) assert.equal(played.body.status.reason, 'fivefold_repetition');
  }
  const project = await server(t);
  assert.equal((await claim(project, 'white', { ...revision, expectedRevision: 0 })).body.error.code, 'DRAW_CLAIM_NOT_AVAILABLE');
});

test('FIDE 75 moves are automatic and checkmate wins at either move limit', () => {
  for (const ply of [100, 149, 150]) {
    const chess = new Chess(`7k/8/6K1/8/8/8/R7/8 w - - ${ply} 80`);
    assert.equal(gameStatus(chess, { rules: 'fide' }).reason, ply === 150 ? 'seventy_five_moves' : null);
  }
  for (const [rules, ply] of [['project', 99], ['fide', 149]]) {
    const chess = new Chess(`7k/5K2/6Q1/8/8/8/8/8 w - - ${ply} 80`);
    chess.move('Qg7#');
    assert.equal(gameStatus(chess, { rules }).state, 'checkmate');
  }
});

test('FIDE fifty-move claim handles the current and prospective position through the API', async (t) => {
  const dir = tempData(t);
  const fixture = await server(t, dir, { rules: 'fide' });
  const file = recordFile(dir, fixture.game.id);
  const record = readRecord(dir, fixture.game.id);
  const chess = new Chess();
  for (const san of ['e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Bc5']) chess.move(san);
  let seed = 1;
  const count = new Map();
  const remaining = 99 - Number(chess.fen().split(' ')[4]);
  for (let i = 0; i < remaining; i++) {
    const quiet = chess.moves({ verbose: true }).filter((move) => move.piece !== 'p' && !move.captured && !/[+#]$/.test(move.san) && (count.get(move.after.split(' ', 4).join(' ')) ?? 0) < 3);
    assert.ok(quiet.length);
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const move = chess.move(quiet[seed % quiet.length].san);
    const key = move.after.split(' ', 4).join(' ');
    count.set(key, (count.get(key) ?? 0) + 1);
  }
  const moves = chess.history();
  const { from, to } = chess.moves({ verbose: true }).find((move) => move.piece !== 'p' && !move.captured && !move.san.endsWith('#'));
  const load = async (tail) => {
    writeFileSync(file, JSON.stringify({ ...record, moves: [...moves, ...tail] }));
    const app = await server(t, dir, { autoReady: false });
    const before = (await app.request(fixture.route)).body;
    return { before, claim: (extra) => app.request(fixture.route + '/draw-claims', { method: 'POST', token: fixture.game.tokens[before.turn],
      body: { expectedRevision: before.revision, reason: 'fifty_moves', ...extra } }) };
  };
  const prospective = await load([]);
  assert.equal((await prospective.claim()).body.error.code, 'DRAW_CLAIM_REJECTED');
  const result = await prospective.claim({ move: { from, to } });
  assert.equal(result.body.status.reason, 'fifty_moves');
  assert.equal(result.body.revision, prospective.before.revision);
  assert.equal(result.body.fen, prospective.before.fen);
  const current = await load([chess.move({ from, to }).san]);
  assert.equal(current.before.status.state, 'active');
  assert.equal((await current.claim()).body.status.reason, 'fifty_moves');
});

test('stale and missing revisions leave a still-legal move and the game untouched', async (t) => {
  const match = await server(t);
  const { request, route, game, move } = match;
  await match.play(['g1 f3', 'g8 f6']);
  const before = (await request(route)).body;
  assert.ok(before.legalMoves.some(({ san }) => san === 'e4'));
  assert.equal((await move('white', 'e2', 'e4', undefined, 0)).body.error.code, 'STALE_REVISION');
  const raw = (body) => request(route + '/moves', { method: 'POST', token: game.tokens.white, body: { from: 'e2', to: 'e4', ...body } });
  assert.equal((await raw({})).status, 428);
  assert.equal((await raw({ expectedRevision: -1 })).status, 400);
  assert.deepEqual((await request(route)).body, before);
});

test('legacy profile can be completed once and compact state tracks mutations without a move', async (t) => {
  const { request, route, ready } = await server(t, null, { autoReady: false });
  const initial = (await request(route + '/state')).body;
  assert.equal((await ready('white', { moveSource: 'model', model: 'demo' })).status, 400);
  await ready('white', { model: 'demo' });
  await ready('black', { model: 'demo', moveSource: 'local' });
  const before = (await request(route)).body;
  assert.equal((await ready('black', modelProfile)).status, 409);
  const completed = (await ready('white', modelProfile)).body;
  assert.deepEqual(completed.players.white, modelProfile);
  assert.equal(completed.revision, initial.revision);
  assert.ok(completed.stateVersion > before.stateVersion);
  assert.equal((await ready('white', modelProfile)).body.stateVersion, completed.stateVersion);
  const compact = (await request(route + '/state')).body;
  assert.equal(compact.stateVersion, completed.stateVersion);
  assert.equal(compact.history, undefined);
  assert.equal(compact.tokenUsage, undefined);
  for (const result of await Promise.all(Array.from({ length: 100 }, () => request(route + '/state')))) assert.deepEqual(result.body, compact);
});

test('100 cached snapshots do not rebuild history; a 20-client broadcast encodes one SSE frame', async (t) => {
  const chess = new Chess();
  const history = t.mock.method(chess, 'history');
  const game = { chess, ready: { white: true, black: true } };
  const first = snapshot(game);
  const historyCalls = history.mock.callCount();
  for (let i = 0; i < 100; i++) assert.equal(snapshot(game), first);
  assert.equal(history.mock.callCount(), historyCalls);
  const match = await server(t);
  const watchers = await Promise.all(Array.from({ length: 20 }, () => observe(t, match.base, match.route)));
  await Promise.all(watchers.map(({ nextState }) => nextState()));
  const stringify = JSON.stringify;
  let encoded = 0;
  const spy = t.mock.method(JSON, 'stringify', function (value, ...args) {
    if (value?.id === match.game.id && value.revision === 1 && value.history) encoded++;
    return stringify(value, ...args);
  });
  try {
    const { body } = await match.move('white', 'e2', 'e4', undefined, 0);
    for (const event of await Promise.all(watchers.map(({ nextState }) => nextState()))) assert.deepEqual(event, body);
    assert.equal(encoded, 2); // One SSE frame plus the HTTP response, not one encoding per watcher.
  } finally { spy.mock.restore(); }
});

test('a legacy game lazily gets its own save without rewriting legacy data or other games', async (t) => {
  const dir = tempData(t);
  const legacy = await server(t, dir);
  const old = readRecord(dir, legacy.game.id);
  const { rules, result, stateVersion, ...record } = old;
  asLegacy(dir, record);
  const previous = readFileSync(path.join(dir, 'games.json'), 'utf8');
  const other = await server(t, dir);
  const untouched = recordFile(dir, other.game.id);
  const inode = statSync(untouched).ino;
  const before = readFileSync(untouched, 'utf8');
  const response = await other.request(legacy.route + '/moves', { method: 'POST', token: legacy.game.tokens.white,
    body: { expectedRevision: 0, from: 'e2', to: 'e4' } });
  assert.equal(response.status, 200);
  assert.equal(readFileSync(path.join(dir, 'games.json'), 'utf8'), previous);
  assert.equal(readFileSync(untouched, 'utf8'), before);
  assert.equal(statSync(untouched).ino, inode);
  const restarted = await server(t, dir, { autoReady: false });
  assert.deepEqual((await restarted.request(legacy.route)).body, response.body);
});

test('a storage failure rolls back the move, including repetition and SSE ordering', async (t) => {
  const dir = tempData(t);
  const match = await server(t, dir);
  const before = await match.play([...knightCycle, ...knightCycle.slice(0, 3)]);
  const { nextState } = await observe(t, match.base, match.route);
  await nextState();
  const blocked = `${recordFile(dir, match.game.id)}.tmp`;
  mkdirSync(blocked);
  const consoleError = t.mock.method(console, 'error', () => {});
  try { assert.equal((await match.move('black', 'f6', 'g8')).status, 500); }
  finally { consoleError.mock.restore(); rmSync(blocked, { recursive: true }); }
  assert.deepEqual((await match.request(match.route)).body, before);
  const succeeded = await match.move('black', 'f6', 'g8');
  assert.deepEqual(await nextState(), succeeded.body);
  assert.equal(succeeded.body.status.reason, 'threefold_repetition');
  assert.equal(succeeded.body.revision, 8);
});
