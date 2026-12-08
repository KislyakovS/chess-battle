export {}; // Explicit module scope, including for editor diagnostics.
const $ = (id) => document.getElementById(id);
const match = location.pathname.match(/^\/games\/([^/]+)\/?$/);
const gameId = match?.[1];
const orientation = new URLSearchParams(location.search).get('view') === 'black' ? 'black' : 'white';
let pieces = new Map();
let shown = -1;
let latest = null;
let draining = false;
let rendered = null;
let resultShown = false;
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
const names = { p: 'пешка', n: 'конь', b: 'слон', r: 'ладья', q: 'ферзь', k: 'король' };
const shapes = {
  p: '<circle cx="32" cy="18" r="8"/><path d="M26 27h12l-2 8 6 13H22l6-13z"/><path d="M20 49h24l3 6H17z"/>',
  r: '<path d="M17 10h7v8h5v-8h6v8h5v-8h7v15l-7 5v15H24V30l-7-5z"/><path d="M22 45h20l5 10H17z"/><path d="M24 28h16"/>',
  n: '<path d="M20 47l3-12 11-8-12 2-6-5L29 12l1-6 7 6c15 2 17 19 10 35z"/><path d="M23 45h22l4 10H17z"/><path d="M34 20h1m-8 9 5 4"/>',
  b: '<path d="M32 9c-3 6-12 10-12 19 0 6 6 9 12 9s12-3 12-9c0-9-9-13-12-19z"/><path d="m35 18-7 10m-1 8-5 12h20l-5-12"/><circle cx="32" cy="7" r="3"/><path d="M21 48h22l5 7H16z"/>',
  q: '<path d="m16 19 7 24h18l7-24-11 12-5-16-5 16z"/><circle cx="15" cy="16" r="3"/><circle cx="32" cy="12" r="3"/><circle cx="49" cy="16" r="3"/><path d="M23 43h18l3 6H20zM20 49h24l4 6H16z"/>',
  k: '<path d="M29 5h6v6h6v6h-6v8h-6v-8h-6v-6h6z"/><path d="M25 42c0-8-10-11-8-18 2-6 10-5 15 1 5-6 13-7 15-1 2 7-8 10-8 18z"/><path d="M24 42h16l4 7H20zM20 49h24l4 6H16z"/>',
};
function icon(type, color) {
  return `<svg viewBox="0 0 64 64" aria-hidden="true"><g fill="${color === 'white' ? '#fffcef' : '#28372d'}" stroke="${color === 'white' ? '#394535' : '#d0d5bd'}" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${shapes[type]}</g></svg>`;
}
function coords(square) {
  const file = square.charCodeAt(0) - 97;
  const rank = Number(square[1]) - 1;
  return orientation === 'white' ? [file, 7 - rank] : [7 - file, rank];
}
function place(element, square) {
  const [x, y] = coords(square);
  element.style.transform = `translate(${x * 100}%, ${y * 100}%)`;
  element.dataset.square = square;
}
function updatePiece(element, type, color) {
  element.innerHTML = icon(type, color);
  element.dataset.type = type;
  element.dataset.color = color;
  element.setAttribute('aria-label', `${color === 'white' ? 'Белые' : 'Чёрные'}: ${names[type]}`);
}
function setupSquares() {
  $('squares').replaceChildren();
  const files = orientation === 'white' ? 'abcdefgh' : 'hgfedcba';
  const ranks = orientation === 'white' ? '87654321' : '12345678';
  for (const rank of ranks) for (const file of files) {
    const square = document.createElement('div');
    square.className = `square ${(file.charCodeAt(0) - 97 + Number(rank)) % 2 ? 'dark' : ''}`;
    square.dataset.square = file + rank;
    $('squares').append(square);
  }
  $('files').innerHTML = [...files].map((file) => `<span>${file}</span>`).join('');
  $('ranks').innerHTML = [...ranks].map((rank) => `<span>${rank}</span>`).join('');
  const top = orientation === 'white' ? 'black' : 'white';
  $('top-player').textContent = top === 'black' ? 'Чёрные' : 'Белые';
  $('bottom-player').textContent = top === 'black' ? 'Белые' : 'Чёрные';
}
function loadPosition(fen) {
  pieces = new Map();
  $('pieces').replaceChildren();
  fen.split(' ')[0].split('/').forEach((row, rank) => {
    let file = 0;
    for (const symbol of row) {
      if (/\d/.test(symbol)) { file += Number(symbol); continue; }
      const square = String.fromCharCode(97 + file++) + (8 - rank);
      const piece = document.createElement('div');
      piece.className = 'piece';
      updatePiece(piece, symbol.toLowerCase(), symbol === symbol.toUpperCase() ? 'white' : 'black');
      place(piece, square);
      pieces.set(square, piece);
      $('pieces').append(piece);
    }
  });
}
function highlight(state) {
  document.querySelectorAll('.square').forEach((square) => square.classList.remove('last', 'check'));
  const last = state.history.at(-1);
  for (const square of [last?.from, last?.to]) {
    if (square) document.querySelector(`.square[data-square="${square}"]`)?.classList.add('last');
  }
  if (state.status.inCheck) {
    const king = [...pieces].find(([, piece]) => piece.dataset.type === 'k' && piece.dataset.color === state.turn);
    if (king) document.querySelector(`.square[data-square="${king[0]}"]`)?.classList.add('check');
  }
}
const resultReasons = { checkmate: 'Мат', stalemate: 'Пат', insufficient_material: 'Недостаточно материала', dead_position: 'Мёртвая позиция', threefold_repetition: 'Троекратное повторение', fivefold_repetition: 'Пятикратное повторение', fifty_moves: 'Правило 50 ходов', seventy_five_moves: 'Правило 75 ходов' };
const modelName = (player) => player?.model ? [player.provider, player.model].filter(Boolean).join(' / ') : 'Модель не указана';
function formatDuration(ms) {
  if (ms == null) return 'Нет данных';
  if (ms < 1000) return 'Менее 1 с';
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}
const numberFormat = new Intl.NumberFormat('ru-RU');
const usageFields = [
  ['totalTokens', 'Всего токенов'], ['input', 'Вход'], ['output', 'Выход'],
  ['reasoning', '↳ Рассуждение'], ['imageOutput', '↳ Изображения'],
  ['cacheRead', 'Чтение из кэша'], ['cacheWrite', 'Запись в кэш'], ['cacheWrite1h', '↳ Кэш на 1 час'],
];
function renderUsage(usage, players) {
  const sides = [usage?.white, usage?.black];
  const hasAttempts = sides.some((side) => side?.attempts);
  $('usage-empty').hidden = hasAttempts;
  $('usage-table').hidden = !hasAttempts;
  const note = $('usage-note');
  note.hidden = !hasAttempts;
  const total = $('usage-total');
  const known = sides.filter((side) => side?.tokens.totalTokens != null);
  total.hidden = !known.length;
  if (known.length) {
    const incomplete = known.length < sides.length || known.some((side) => side.withUsage < side.attempts);
    const sum = known.reduce((all, side) => all + side.tokens.totalTokens, 0);
    total.textContent = `${incomplete ? 'Учтено токенов' : 'Токенов за партию'}: ${numberFormat.format(sum)}`;
  }
  if (!hasAttempts) return;
  for (const color of ['white', 'black']) $(`usage-${color}-model`).textContent = players?.[color]?.model ?? '—';
  const rows = document.createDocumentFragment();
  function row(label, values) {
    const tr = document.createElement('tr');
    const th = document.createElement('th');
    th.scope = 'row';
    th.textContent = label;
    tr.append(th);
    for (const value of values) {
      const td = document.createElement('td');
      td.textContent = value;
      tr.append(td);
    }
    rows.append(tr);
  }
  let partial = false;
  for (const [field, label] of usageFields) {
    row(label, sides.map((side) => {
      const value = side?.tokens[field];
      if (value == null) return '—';
      const incomplete = side.withUsage < side.attempts || side.reported[field] < side.messages;
      partial ||= incomplete;
      return `${numberFormat.format(value)}${incomplete ? '*' : ''}`;
    }));
  }
  for (const [field, label] of [['attempts', 'Запросы к LLM'], ['valid', 'Допустимые ответы'], ['invalid', 'Недопустимые ответы'], ['error', 'Ошибки и тайм-ауты']]) {
    row(label, sides.map((side) => side?.attempts ? numberFormat.format(side[field]) : '—'));
  }
  row('Запросы без счётчика', sides.map((side) => side?.attempts ? numberFormat.format(side.attempts - side.withUsage) : '—'));
  $('usage-rows').replaceChildren(rows);
  note.textContent = `${partial ? '* Известная часть: не все запросы или ответы содержали этот счётчик. ' : ''}— Нет данных. Рассуждение и изображения уже учтены в выходе, кэш на 1 час — в записи в кэш.`;
}
function renderResult({ status, players, clock, tokenUsage }) {
  if (status.state !== 'checkmate' && status.state !== 'draw') return;
  const { winner, reason } = status;
  const score = winner === 'white' ? '1–0' : winner === 'black' ? '0–1' : '½–½';
  $('result-title').textContent = winner === 'white' ? 'Победа белых' : winner === 'black' ? 'Победа чёрных' : 'Ничья';
  const model = $('result-model');
  model.hidden = !winner;
  if (winner) {
    const player = players?.[winner];
    model.textContent = modelName(player) + (player?.moveSource === 'local' ? ' · ходы выбирал локальный алгоритм' : '');
  }
  $('result-score').textContent = score;
  $('result-reason').textContent = resultReasons[reason] ?? '—';
  $('result-duration').textContent = formatDuration(clock?.elapsedMs);
  renderUsage(tokenUsage, players);
  $('open-result').textContent = `Итог партии · ${score}`;
  $('open-result').hidden = false;
  if (!resultShown) {
    resultShown = true;
    $('result-dialog').showModal();
  }
}
function renderPlayers(state) {
  const top = orientation === 'white' ? 'black' : 'white';
  for (const [position, color] of [['top', top], ['bottom', orientation]]) {
    const badge = $(`${position}-agent`);
    const player = state.players?.[color];
    const model = modelName(player);
    const source = player?.moveSource === 'local' ? 'ходы: локальный алгоритм' : player?.moveSource === 'model' ? 'ходы: модель' : null;
    badge.textContent = [model, player?.reasoning && `reasoning: ${player.reasoning}`, source].filter(Boolean).join(' · ');
    badge.hidden = !player && !state.clock?.ready?.[color];
  }
}
function renderHistory(moves) {
  const history = $('history');
  const scrollTop = history.scrollTop;
  const nearBottom = history.scrollHeight - scrollTop - history.clientHeight < 45;
  const rows = document.createDocumentFragment();
  for (let i = 0; i < moves.length; i += 2) {
    const row = document.createElement('tr');
    const number = document.createElement('th');
    number.scope = 'row';
    number.textContent = String(i / 2 + 1);
    row.append(number);
    for (let offset = 0; offset < 2; offset++) {
      const cell = document.createElement('td');
      cell.textContent = moves[i + offset]?.san ?? '—';
      if (i + offset === moves.length - 1) cell.className = 'latest';
      row.append(cell);
    }
    rows.append(row);
  }
  $('move-rows').replaceChildren(rows);
  $('empty-history').hidden = moves.length > 0;
  history.scrollTop = nearBottom ? history.scrollHeight : scrollTop;
}
function renderState(state) {
  renderPlayers(state);
  $('board').setAttribute('aria-label', `Шахматная доска, вид ${orientation === 'white' ? 'белых' : 'чёрных'}. Позиция: ${state.fen}`);
  const { state: phase } = state.status;
  $('top-turn').hidden = phase !== 'active' || state.turn === orientation;
  $('bottom-turn').hidden = phase !== 'active' || state.turn !== orientation;
  if (rendered?.revision !== state.revision) renderHistory(state.history);
  highlight(state);
  renderResult(state);
  rendered = state;
}
async function animateMove(move) {
  const piece = pieces.get(move.from);
  if (!piece) { loadPosition(move.after); return; }
  const capturedSquare = move.flags.includes('e') ? move.to[0] + move.from[1] : move.to;
  pieces.get(capturedSquare)?.remove();
  pieces.delete(capturedSquare);
  pieces.delete(move.from);
  pieces.set(move.to, piece);
  const moving = [piece];
  piece.classList.add('moving');
  place(piece, move.to);
  if (move.flags.includes('k') || move.flags.includes('q')) {
    const rank = move.from[1];
    const from = (move.flags.includes('k') ? 'h' : 'a') + rank;
    const to = (move.flags.includes('k') ? 'f' : 'd') + rank;
    const rook = pieces.get(from);
    if (rook) {
      pieces.delete(from);
      pieces.set(to, rook);
      rook.classList.add('moving');
      moving.push(rook);
      place(rook, to);
    }
  }
  // CSS moves the same DOM nodes, including both pieces in castling.
  // Queue snapshots so rapid API moves never overwrite an in-flight transition.
  if (!reducedMotion.matches) await new Promise((resolve) => setTimeout(resolve, 360));
  if (move.promotion) updatePiece(piece, move.promotion, move.color);
  moving.forEach((element) => element.classList.remove('moving'));
}
async function drain() {
  if (draining) return;
  draining = true;
  try {
    while (latest && shown < latest.revision) {
      const state = latest;
      // Catch up immediately on a large backlog.
      if (state.revision - shown > 3) {
        loadPosition(state.fen);
        shown = state.revision;
        break;
      }
      const move = state.history[shown];
      await animateMove(move);
      shown++;
      if (shown === latest.revision) break;
      renderState({
        ...state, revision: shown, fen: move.after,
        turn: move.color === 'white' ? 'black' : 'white',
        history: state.history.slice(0, shown),
        status: { state: 'active', inCheck: move.san.includes('+'), winner: null, reason: null },
      });
    }
    if (latest && shown === latest.revision && rendered !== latest) renderState(latest);
  } finally { draining = false; }
}
function receive(state) {
  if (latest && state.revision < latest.revision) return;
  latest = state;
  if (shown === -1) {
    loadPosition(state.fen);
    shown = state.revision;
    renderState(state);
  } else {
    void drain();
  }
}
function notice(message = '') {
  $('notice').textContent = message;
  $('notice').hidden = !message;
}
async function api(url, options = {}) {
  const response = await fetch(url, { ...options, headers: { Accept: 'application/json', ...options.headers } });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error?.message || 'Сервер недоступен.');
  return body;
}
$('create-game').addEventListener('click', async () => {
  $('create-game').disabled = true;
  notice();
  try {
    const game = await api('/games', { method: 'POST' });
    $('welcome').hidden = true;
    $('credentials').hidden = false;
    $('credential-id').textContent = game.id;
    for (const color of ['white', 'black']) {
      const row = document.createElement('div');
      row.className = 'credential-row';
      const label = document.createElement('strong');
      label.textContent = `${color === 'white' ? 'Белые' : 'Чёрные'} · токен агента`;
      const token = document.createElement('code');
      token.textContent = game.tokens[color];
      const link = document.createElement('a');
      link.href = new URL(game.views[color]).pathname + `?view=${color}`;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = `Открыть доску ${color === 'white' ? 'белых' : 'чёрных'} ↗`;
      row.append(label, token, link);
      $('credential-fields').append(row);
    }
  } catch (error) { notice(error.message); }
  finally { $('create-game').disabled = false; }
});
if (gameId) {
  $('open-result').addEventListener('click', () => $('result-dialog').showModal());
  $('result-dialog').addEventListener('close', () => $('open-result').focus({ preventScroll: true }));
  notice('Загружаем партию…');
  const route = `/games/${encodeURIComponent(gameId)}`;
  try {
    const state = await api(route);
    setupSquares();
    notice();
    $('game').hidden = false;
    receive(state);
    const events = new EventSource(`${route}/events`);
    events.addEventListener('state', (event) => { notice(); receive(JSON.parse(event.data)); });
    events.onerror = () => {
      if (latest?.status.state === 'active' || latest?.status.state === 'waiting') notice('Связь прервалась. Переподключаемся…');
    };
    window.addEventListener('pagehide', () => events.close(), { once: true });
    window.addEventListener('pageshow', (event) => { if (event.persisted) location.reload(); });
  } catch (error) { notice(error.message); }
} else {
  $('welcome').hidden = false;
}
