import express from 'express';
import { Chess } from 'chess.js';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readTokenUsage, summarizeUsage } from './usage.js';

const root = path.dirname(fileURLToPath(import.meta.url));
const colorName = (color) => color === 'w' ? 'white' : 'black';
const hash = (token) => createHash('sha256').update(token).digest('hex');
const fail = (res, status, code, message) => res.status(status).json({ error: { code, message } });
const emptyPlayers = () => ({ white: null, black: null });
const emptyReports = () => ({ white: {}, black: {} });
const reportIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const playerFields = {
  provider: /^[\w.-]{1,60}$/,
  model: /^[\w./:@+-]{1,120}$/,
  reasoning: /^[\w.-]{1,24}$/,
  moveSource: /^(local|model)$/,
};

function readPlayer(body) {
  if (body === undefined) return null;
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Ожидается объект JSON.');
  const player = {};
  for (const [field, pattern] of Object.entries(playerFields)) {
    const value = body[field];
    if (value === undefined) continue;
    if (typeof value !== 'string' || !pattern.test(value)) throw new Error(`Неверное значение поля ${field}.`);
    player[field] = value;
  }
  return Object.keys(player).length ? player : null;
}

const positionKey = (fen) => fen.split(' ', 4).join(' ');
const halfmoves = (chess) => Number(chess.fen().split(' ')[4]);
const draw = (reason, inCheck) => ({ state: 'draw', winner: null, reason, inCheck });

function positionCounts(chess) {
  const counts = new Map();
  const history = chess.history({ verbose: true });
  for (const fen of [history[0]?.before ?? chess.fen(), ...history.map(({ after }) => after)]) {
    const key = positionKey(fen);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

export function gameStatus(chess, { counts, rules = 'project', legacy = false } = {}) {
  const inCheck = chess.isCheck();
  if (chess.isCheckmate()) return { state: 'checkmate', winner: colorName(chess.turn() === 'w' ? 'b' : 'w'), reason: 'checkmate', inCheck };
  if (chess.isStalemate()) return draw('stalemate', inCheck);
  if (chess.isInsufficientMaterial()) return draw('insufficient_material', inCheck);
  if (!legacy && chess.moves({ verbose: true }).every(({ after }) => {
    const next = new Chess(after);
    return next.isInsufficientMaterial() || next.isStalemate();
  })) return draw('dead_position', inCheck);
  const repeats = legacy ? (chess.isThreefoldRepetition() ? 3 : 0) :
    (counts ?? positionCounts(chess)).get(positionKey(chess.fen())) ?? 0;
  if (repeats >= (rules === 'fide' ? 5 : 3)) return draw(rules === 'fide' ? 'fivefold_repetition' : 'threefold_repetition', inCheck);
  if (halfmoves(chess) >= (rules === 'fide' ? 150 : 100)) return draw(rules === 'fide' ? 'seventy_five_moves' : 'fifty_moves', inCheck);
  return { state: 'active', winner: null, reason: null, inCheck };
}

function matchStatus(game) {
  const status = game.result ?? gameStatus(game.chess, game);
  if (status.state === 'active' && !(game.ready.white && game.ready.black) && game.chess.moveNumber() === 1 && game.chess.turn() === 'w') {
    return { ...status, state: 'waiting' };
  }
  return status;
}

const snapshots = new WeakMap();
const compact = ({ id, fen, turn, revision, stateVersion, rules, status, legalMoves }) =>
  ({ id, fen, turn, revision, stateVersion, rules, status, legalMoves });

const historyEntry = ({ from, to, promotion, san, color, piece, captured, flags, before, after }, index) => ({
  ply: index + 1, from, to, promotion, san, color: colorName(color), piece, captured, flags, before, after,
});

export function snapshot(game) {
  if (snapshots.has(game)) return snapshots.get(game);
  const status = matchStatus(game);
  const elapsedMs = game.finishedAt == null || game.startedAt == null
    ? null : Math.max(0, game.finishedAt - game.startedAt);
  const history = game.history ?? game.chess.history({ verbose: true }).map(historyEntry);
  const state = {
    id: game.id,
    rules: game.rules ?? 'project',
    stateVersion: game.stateVersion ?? 0,
    moveProtocol: 2,
    fen: game.chess.fen(),
    turn: colorName(game.chess.turn()),
    revision: history.length,
    status,
    players: game.players,
    tokenUsage: { white: summarizeUsage(game.usageReports?.white), black: summarizeUsage(game.usageReports?.black) },
    clock: { ready: game.ready, elapsedMs },
    legalMoves: status.state === 'active' ? game.chess.moves({ verbose: true }).map(({ from, to, promotion, san }) => ({ from, to, ...(promotion ? { promotion } : {}), san })) : [],
    history,
  };
  snapshots.set(game, state);
  return state;
}

function update(game, changes) {
  Object.assign(game, changes);
  game.stateVersion++;
  snapshots.delete(game);
}

// Pass dataDir: null for isolated, in-memory tests.
export function createApp({ dataDir = path.join(root, 'data') } = {}) {
  const app = express();
  const games = new Map();
  const recordsDir = dataDir && path.join(dataDir, 'games');
  if (recordsDir) {
    mkdirSync(recordsDir, { recursive: true });
    const records = new Map();
    try {
      const saved = JSON.parse(readFileSync(path.join(dataDir, 'games.json'), 'utf8'));
      for (const record of saved) records.set(record.id, record);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    for (const file of readdirSync(recordsDir)) {
      if (!/^[a-f0-9]{64}\.json$/.test(file)) continue; // An interrupted write may leave a .tmp file.
      const record = JSON.parse(readFileSync(path.join(recordsDir, file), 'utf8'));
      if (typeof record.id !== 'string' || `${hash(record.id)}.json` !== file) throw new Error(`Повреждён файл партии: ${file}`);
      records.set(record.id, record); // A later per-game save supersedes its legacy copy.
    }
    for (const record of records.values()) {
      const chess = new Chess();
      const counts = new Map([[positionKey(chess.fen()), 1]]);
      const history = record.moves.map((san, index) => {
        const move = chess.move(san);
        const key = positionKey(move.after);
        counts.set(key, (counts.get(key) ?? 0) + 1);
        return historyEntry(move, index);
      });
      const rules = record.rules ?? 'project';
      const legacyStatus = record.rules == null ? gameStatus(chess, { legacy: true }) : null;
      const result = record.result ?? (legacyStatus && legacyStatus.state !== 'active' ? legacyStatus : null);
      games.set(record.id, {
        id: record.id, hashes: record.hashes, chess, counts, rules, result, stateVersion: record.stateVersion ?? 0,
        moves: record.moves, history, clients: new Set(),
        ready: record.ready ?? { white: false, black: false },
        players: record.players ?? emptyPlayers(),
        usageReports: record.usageReports ?? emptyReports(),
        // Recover the start time from old saves, but never enforce their deadline.
        startedAt: record.startedAt ?? (record.deadlineAt != null && record.durationMs != null
          ? record.deadlineAt - record.durationMs : null),
        finishedAt: record.finishedAt ?? null,
      });
    }
  }
  function persist({ id, hashes, moves, ready, players, startedAt, finishedAt, usageReports, rules, result, stateVersion }) {
    if (!recordsDir) return;
    const record = { id, hashes, moves, ready, players, startedAt, finishedAt, usageReports, rules, result,
      stateVersion: stateVersion + Number(games.has(id)) };
    const target = path.join(recordsDir, `${hash(id)}.json`);
    writeFileSync(`${target}.tmp`, JSON.stringify(record), { mode: 0o600 });
    renameSync(`${target}.tmp`, target);
  }
  function broadcast(game, state = snapshot(game)) {
    if (!game.clients.size) return;
    const frame = eventFrame(state);
    for (const send of game.clients) send(frame);
  }
  function authenticate(req, res, next) {
    const token = /^Bearer ([A-Za-z0-9_-]+)$/i.exec(req.get('authorization') || '')?.[1];
    if (!token) return fail(res, 401, 'TOKEN_REQUIRED', 'Нужен токен игрока: Authorization: Bearer …');
    const digest = Buffer.from(hash(token), 'hex');
    const color = ['white', 'black'].find((c) => timingSafeEqual(digest, Buffer.from(res.locals.game.hashes[c], 'hex')));
    if (!color) return fail(res, 403, 'INVALID_TOKEN', 'Токен не принадлежит игроку этой партии.');
    res.locals.color = color;
    next();
  }
  app.disable('x-powered-by');
  app.use(express.json({ limit: '2kb' }));
  app.use((_req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Referrer-Policy', 'no-referrer');
    res.set('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'");
    next();
  });
  app.use('/games', (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  app.use(express.static(path.join(root, 'public')));

  app.post('/games', (req, res) => {
    const rules = req.body?.rules ?? 'project';
    if (!['project', 'fide'].includes(rules)) return fail(res, 400, 'INVALID_RULES', 'Допустимые правила: project или fide.');
    const tokens = { white: randomBytes(32).toString('base64url'), black: randomBytes(32).toString('base64url') };
    const chess = new Chess();
    const game = {
      id: randomUUID(), chess, hashes: { white: hash(tokens.white), black: hash(tokens.black) },
      counts: new Map([[positionKey(chess.fen()), 1]]), rules, result: null, moves: [], history: [], stateVersion: 0,
      clients: new Set(), ready: { white: false, black: false }, players: emptyPlayers(),
      usageReports: emptyReports(), startedAt: null, finishedAt: null,
    };
    persist(game);
    games.set(game.id, game);
    const boardUrl = `${req.protocol}://${req.get('host')}/games/${game.id}`;
    res.status(201).json({ id: game.id, rules, boardUrl, views: { white: `${boardUrl}?view=white`, black: `${boardUrl}?view=black` }, tokens });
  });
  app.param('id', (_req, res, next, id) => {
    const game = games.get(id);
    if (!game) return fail(res, 404, 'GAME_NOT_FOUND', 'Партия не найдена. Проверьте ID.');
    res.locals.game = game;
    next();
  });
  app.get('/games/:id', (req, res) => {
    // Browser navigation asks for HTML; curl's */* and fetch's application/json get JSON.
    res.vary('Accept');
    if (req.accepts(['json', 'html']) === 'html') return res.sendFile(path.join(root, 'public', 'index.html'));
    res.json(snapshot(res.locals.game));
  });
  app.get('/games/:id/state', (_req, res) => res.json(compact(snapshot(res.locals.game))));
  const eventFrame = (state) => `id: ${state.revision}\nevent: state\ndata: ${JSON.stringify(state)}\n\n`;
  app.get('/games/:id/events', (req, res) => {
    const game = res.locals.game;
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    res.write('retry: 1500\n\n');
    const send = (frame) => {
      // A slow observer must not accumulate unbounded buffered snapshots.
      if (res.writableLength > 1024 * 1024) { res.destroy(); return; }
      res.write(frame);
    };
    game.clients.add(send);
    // Full authoritative snapshot also catches moves made between GET and SSE or during reconnect.
    send(eventFrame(snapshot(game)));
    const heartbeat = setInterval(() => res.write(': heartbeat\n\n'), 15000);
    req.on('close', () => {
      clearInterval(heartbeat);
      game.clients.delete(send);
    });
  });
  app.post('/games/:id/ready', authenticate, (req, res) => {
    const { game, color } = res.locals;
    let player;
    try { player = readPlayer(req.body); }
    catch (error) { return fail(res, 400, 'INVALID_PLAYER_PROFILE', error.message); }
    const { state: phase } = snapshot(game).status;
    const respond = () => res.json({ ...snapshot(game), playerColor: color });
    if (!['waiting', 'active'].includes(phase)) return respond();
    const existing = game.players[color];
    if (player && Object.entries(player).some(([field, value]) => existing?.[field] != null && existing[field] !== value)) {
      return fail(res, 409, 'PROFILE_CONFLICT', 'Профиль этого игрока уже содержит другое значение.');
    }
    const merged = player ? { ...existing, ...player } : existing;
    const changesProfile = player && Object.keys(merged).length !== Object.keys(existing ?? {}).length;
    if (changesProfile && merged.moveSource === 'model' && !['provider', 'model', 'reasoning'].every((field) => merged[field])) {
      return fail(res, 400, 'INVALID_PLAYER_PROFILE', 'Для модели требуются provider, model и reasoning.');
    }
    if (!changesProfile && (phase !== 'waiting' || game.ready[color])) return respond();
    const ready = { ...game.ready, [color]: true };
    const players = changesProfile ? { ...game.players, [color]: merged } : game.players;
    const startedAt = game.startedAt ?? (phase === 'waiting' && ready.white && ready.black ? Date.now() : null);
    persist({ ...game, ready, players, startedAt });
    update(game, { ready, players, startedAt });
    const state = snapshot(game);
    broadcast(game, state);
    res.json({ ...state, playerColor: color });
  });
  app.post('/games/:id/usage', authenticate, (req, res) => {
    const { game, color } = res.locals;
    const phase = snapshot(game).status.state;
    if (game.players[color]?.moveSource !== 'model' || phase === 'waiting') {
      return fail(res, 409, 'USAGE_NOT_AVAILABLE', 'Статистика доступна для зарегистрированной модели после начала партии.');
    }
    const { reportId, outcome, usages } = req.body ?? {};
    if (typeof reportId !== 'string' || !reportIdPattern.test(reportId) || !['valid', 'invalid', 'error'].includes(outcome) ||
        !Array.isArray(usages) || usages.length > 10) {
      return fail(res, 400, 'INVALID_USAGE', 'Нужны идентификатор отчёта, статус ответа и список расхода токенов.');
    }
    const tokens = usages.map(readTokenUsage);
    if (tokens.includes(null)) return fail(res, 400, 'INVALID_USAGE', 'Неверные счётчики токенов.');
    const reports = game.usageReports[color];
    if (Object.hasOwn(reports, reportId)) return res.json({ recorded: false });
    if (Object.keys(reports).length >= 2048) return fail(res, 409, 'USAGE_LIMIT', 'Достигнут лимит отчётов игрока.');
    const usageReports = { ...game.usageReports, [color]: { ...reports, [reportId]: { outcome, usages: tokens } } };
    persist({ ...game, usageReports });
    update(game, { usageReports });
    if (phase !== 'active') broadcast(game);
    res.json({ recorded: true });
  });
  function checkRevision(req, res, game) {
    const revision = req.body?.expectedRevision;
    if (revision === undefined) { fail(res, 428, 'REVISION_REQUIRED', 'Укажите expectedRevision из снимка позиции.'); return false; }
    if (!Number.isSafeInteger(revision) || revision < 0) { fail(res, 400, 'INVALID_REVISION', 'expectedRevision должна быть целым неотрицательным числом.'); return false; }
    if (revision !== game.moves.length) { fail(res, 409, 'STALE_REVISION', 'Позиция уже изменилась. Получите актуальное состояние.'); return false; }
    return true;
  }
  function readMove(res, chess, body) {
    const { from, to, promotion } = body ?? {};
    if (typeof from !== 'string' || typeof to !== 'string' || !/^[a-h][1-8]$/.test(from) || !/^[a-h][1-8]$/.test(to) || (promotion !== undefined && !['q', 'r', 'b', 'n'].includes(promotion))) {
      fail(res, 400, 'INVALID_MOVE_FORMAT', 'Укажите from и to, например e2 и e4. promotion: q, r, b или n.'); return null;
    }
    if (chess.get(from)?.color !== chess.turn()) { fail(res, 422, 'ILLEGAL_MOVE', 'На исходной клетке нет вашей фигуры.'); return null; }
    const possible = chess.moves({ square: from, verbose: true }).filter((move) => move.to === to);
    if (promotion === undefined && possible.some((move) => move.promotion)) { fail(res, 422, 'PROMOTION_REQUIRED', 'Для превращения пешки укажите promotion: q, r, b или n.'); return null; }
    const move = possible.find((move) => move.promotion === promotion);
    if (!move) { fail(res, 422, 'ILLEGAL_MOVE', 'Нелегальный ход: проверьте доступные ходы и безопасность короля.'); return null; }
    return move;
  }
  app.post('/games/:id/draw-claims', authenticate, (req, res) => {
    const { game, color } = res.locals;
    if (!checkRevision(req, res, game)) return;
    const { status, turn, fen } = snapshot(game);
    if (game.rules !== 'fide' || status.state !== 'active') return fail(res, 409, 'DRAW_CLAIM_NOT_AVAILABLE', 'Заявление доступно только в активной партии по правилам ФИДЕ.');
    if (turn !== color) return fail(res, 409, 'NOT_YOUR_TURN', 'Заявление подаёт игрок, которому предстоит ход.');
    const { reason, move } = req.body;
    if (!['threefold_repetition', 'fifty_moves'].includes(reason) || (move !== undefined && (!move || typeof move !== 'object' || Array.isArray(move)))) {
      return fail(res, 400, 'INVALID_DRAW_CLAIM', 'Укажите основание и, при необходимости, предполагаемый ход.');
    }
    const intended = move === undefined ? null : readMove(res, game.chess, move);
    if (move !== undefined && !intended) return;
    const target = intended?.after ?? fen;
    const valid = reason === 'threefold_repetition' ? (game.counts.get(positionKey(target)) ?? 0) + Number(Boolean(intended)) >= 3 : Number(target.split(' ')[4]) >= 100;
    if (!valid) return fail(res, 409, 'DRAW_CLAIM_REJECTED', 'Условие ничьей не выполнено.');
    const changes = { result: draw(reason, status.inCheck), finishedAt: Date.now() };
    persist({ ...game, ...changes });
    update(game, changes);
    const state = snapshot(game);
    broadcast(game, state);
    res.json(state);
  });
  app.post('/games/:id/moves', authenticate, (req, res) => {
    const { game, color } = res.locals;
    if (!checkRevision(req, res, game)) return;
    const { status } = snapshot(game);
    if (status.state === 'waiting') return fail(res, 409, 'NOT_STARTED', 'Оба игрока должны подтвердить готовность.');
    if (status.state !== 'active') return fail(res, 409, 'GAME_OVER', 'Партия уже завершена. Новые ходы не принимаются.');
    if (colorName(game.chess.turn()) !== color) return fail(res, 409, 'NOT_YOUR_TURN', `Сейчас ходят ${game.chess.turn() === 'w' ? 'белые' : 'чёрные'}.`);
    const chess = game.chess;
    const move = readMove(res, chess, req.body);
    if (!move) return;
    const applied = chess.move({ from: move.from, to: move.to, promotion: move.promotion });
    const key = positionKey(applied.after);
    const previousCount = game.counts.get(key) ?? 0;
    game.counts.set(key, previousCount + 1);
    let changes;
    try {
      const status = gameStatus(chess, game);
      const result = status.state === 'active' ? null : status;
      changes = { moves: [...game.moves, applied.san], history: [...game.history, historyEntry(applied, game.moves.length)],
        result, finishedAt: result ? Date.now() : null };
      // This synchronous transaction is not visible to other requests before it commits.
      persist({ ...game, ...changes });
    } catch (error) {
      chess.undo();
      if (previousCount) game.counts.set(key, previousCount);
      else game.counts.delete(key);
      throw error;
    }
    update(game, changes);
    const state = snapshot(game);
    broadcast(game, state);
    res.json(state);
  });
  app.use((_req, res) => fail(res, 404, 'NOT_FOUND', 'Маршрут не найден.'));
  app.use((error, _req, res, _next) => {
    if (error.type === 'entity.parse.failed') return fail(res, 400, 'INVALID_JSON', 'Тело запроса должно быть корректным JSON.');
    if (error.type === 'entity.too.large') return fail(res, 413, 'BODY_TOO_LARGE', 'Тело запроса слишком большое.');
    console.error(error);
    fail(res, 500, 'INTERNAL_ERROR', 'Не удалось сохранить изменение. Попробуйте ещё раз.');
  });
  return app;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || '127.0.0.1';
  createApp({ dataDir: process.env.DATA_DIR || path.join(root, 'data') }).listen(port, host, () => {
    console.log(`Шахматы · http://${host}:${port}`);
  });
}
