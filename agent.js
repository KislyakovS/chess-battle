import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { readTokenUsage } from './usage.js';

const run = promisify(execFile);
const uci = ({ from, to, promotion = '' }) => `${from}${to}${promotion}`;
const thinkingLevels = /^(off|minimal|low|medium|high|xhigh|max)$/;

export function parsePiOutput(stdout = '') {
  const usages = [];
  let text = '', failed = false, invalidUsage = false;
  for (const line of stdout.split('\n')) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    const message = event?.message;
    if (event?.type !== 'message_end' || message?.role !== 'assistant') continue;
    failed = ['error', 'aborted'].includes(message.stopReason);
    const usage = readTokenUsage(message.usage);
    if (usage && (!failed || usage.totalTokens > 0)) usages.push(usage);
    else if (!usage && Object.hasOwn(message, 'usage')) invalidUsage = true;
    text = (Array.isArray(message.content) ? message.content : []).filter((block) => block?.type === 'text').map((block) => block.text).join('');
  }
  return { text, usages: invalidUsage ? [] : usages, failed, ...(invalidUsage && { invalidUsage }) };
}

export function createPiPrompt({ provider, model, reasoning }) {
  const args = ['-p', '--mode', 'json', '--offline', '--no-session', '--no-tools', '--no-extensions', '--no-mcp',
    '--no-skills', '--no-prompt-templates', '--no-context-files', '--no-approve',
    '--model', `${provider}/${model}`, '--thinking', reasoning,
    '--system-prompt', 'You are playing chess. Choose the strongest move for your side. Reply with exactly one UCI move from the legal list, with no Markdown or explanation.'];
  // The model process needs Pi credentials, not the game's credentials or parent session identity.
  const env = { ...process.env };
  for (const key of ['TOKEN', 'ID', 'BASE', 'PI_SESSION_FILE', 'PI_SESSION_ID']) delete env[key];
  const executable = env.LLM_CLI || 'pi';
  return async (prompt, { timeout }) => {
    const modelError = `Ошибка LLM (${provider}/${model}); проверьте доступность модели и авторизацию.`;
    let stdout;
    try {
      const result = run(executable, [...args, '--', prompt], { env, timeout, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024 });
      result.child.stdin.end(); // Pi print mode reads piped stdin until EOF.
      ({ stdout } = await result);
    } catch (error) {
      const message = error.code === 'ENOENT' ? `Команда LLM-клиента (${executable}) не найдена.` :
        error.killed ? 'LLM не вернула ход в отведённое время.' : modelError;
      const { usages, invalidUsage } = parsePiOutput(error.stdout);
      throw Object.assign(new Error(message), { usages, invalidUsage });
    }
    const reply = parsePiOutput(stdout);
    if (reply.failed) throw Object.assign(new Error(modelError), { usages: reply.usages, invalidUsage: reply.invalidUsage });
    return reply;
  };
}

export async function chooseModelMove({ fen, turn, legalMoves }, promptModel, { budgetMs = 60_000, reportUsage = async () => {} } = {}) {
  if (!legalMoves.length) throw new Error('Сервер не предоставил допустимые ходы.');
  const moves = new Map(legalMoves.map((move) => [uci(move), move]));
  const deadline = performance.now() + budgetMs;
  const prompt = `You are ${turn}. FEN: ${fen}\nLegal UCI moves: ${[...moves.keys()].join(' ')}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    const timeout = Math.floor(deadline - performance.now());
    if (timeout <= 0) break;
    let reply;
    try {
      reply = await promptModel(prompt + (attempt ? '\nYour previous answer was invalid. Reply with exactly one move from the list.' : ''), { timeout });
    } catch (error) {
      await reportUsage({ outcome: 'error', usages: error.usages ?? [], ...(error.invalidUsage && { invalidUsage: true }) });
      throw error;
    }
    const move = moves.get((typeof reply === 'string' ? reply : reply.text).trim());
    await reportUsage({ outcome: move ? 'valid' : 'invalid', usages: reply.usages ?? [], ...(reply.invalidUsage && { invalidUsage: true }) });
    if (move) return move;
  }
  throw new Error('Модель не вернула допустимый ход в формате UCI.');
}

const temporaryStatuses = new Set([408, 429, 502, 503, 504]);
const resyncCodes = new Set(['STALE_REVISION', 'NOT_YOUR_TURN', 'GAME_OVER']);
const temporaryFetch = (error) => ['TimeoutError', 'AbortError'].includes(error.name) ||
  ['EAI_AGAIN', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT'].includes(error.cause?.code ?? error.code);

export async function playGame({ base, id, token, profile, promptModel = createPiPrompt(profile), log = console.log,
  fetchImpl = fetch, pause = sleep, retryBudgetMs = 15_000 }) {
  const url = `${base.replace(/\/$/, '')}/games/${encodeURIComponent(id)}`;
  const deadline = () => performance.now() + retryBudgetMs;
  async function request(endpoint, body, end) {
    const timeout = Math.min(5000, Math.floor(end - performance.now()));
    if (timeout <= 0) throw new Error('Исчерпан бюджет сетевых повторов.');
    let response;
    try {
      response = await fetchImpl(url + endpoint, {
        ...(body && { method: 'POST', body: JSON.stringify(body) }),
        headers: { Accept: 'application/json', ...(body && { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }) },
        signal: AbortSignal.timeout(timeout),
      });
    } catch (error) { throw Object.assign(error, { retryable: temporaryFetch(error) }); }
    const state = await response.json().catch(() => null);
    if (response.ok && state && typeof state === 'object') return state;
    const retryAfter = response.headers.get('retry-after');
    const delay = retryAfter == null ? 0 : /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now();
    throw Object.assign(new Error(state?.error?.message || (response.ok ? 'Не получен полный ответ сервера.' : `HTTP ${response.status}`)), {
      code: state?.error?.code, retryable: temporaryStatuses.has(response.status) || response.ok,
      uncertain: response.status === 500, delay: Number.isFinite(delay) ? Math.max(0, delay) : 0,
    });
  }
  async function backoff(error, attempt, end) {
    const delay = Math.max(error.delay ?? 0, 100 * 2 ** attempt + Math.floor(Math.random() * 50));
    if (performance.now() + delay >= end) throw error;
    await pause(delay);
  }
  async function retry(endpoint, body, end = deadline()) {
    for (let attempt = 0; ; attempt++) {
      try { return await request(endpoint, body, end); }
      catch (error) {
        if ((!error.retryable && !error.uncertain) || attempt >= 2) throw error;
        await backoff(error, attempt, end);
      }
    }
  }
  async function submit(state, move, color) {
    const end = deadline();
    const { from, to, promotion } = move;
    const body = { from, to, promotion, expectedRevision: state.revision };
    for (let attempt = 0; ; attempt++) {
      try { return { state: await request('/moves', body, end), played: true }; }
      catch (error) {
        if (!error.retryable && !error.uncertain && !resyncCodes.has(error.code)) throw error;
        let current;
        try { current = await retry('', undefined, end); }
        catch (cause) { throw new Error('Не удалось сверить позицию после отправки хода; результат запроса неизвестен.', { cause }); }
        const committed = current.history[state.revision];
        if (current.revision > state.revision) return { state: current,
          played: committed?.color === color && committed.from === from && committed.to === to && committed.promotion === promotion };
        if (resyncCodes.has(error.code) || current.status.state !== 'active' || current.turn !== color) return { state: current, played: false };
        if (current.revision !== state.revision || attempt >= 2) throw error;
        await backoff(error, attempt, end);
      }
    }
  }
  async function reportUsage({ invalidUsage, ...report }) {
    if (invalidUsage) log('LLM-клиент вернул противоречивые счётчики; расход этой попытки неизвестен.');
    const payload = { reportId: randomUUID(), ...report };
    try { await retry('/usage', payload); }
    catch (error) { log(`Не удалось сохранить статистику токенов: ${error.message}`); }
  }
  let state = await retry('/ready', { ...profile, moveSource: 'model' });
  if (state.moveProtocol !== 2) throw new Error('Сервер не поддерживает обязательную ревизию хода; обновите сервер.');
  const color = state.playerColor;
  if (state.status.state === 'active' || state.status.state === 'waiting') {
    const player = state.players[color];
    if (player?.moveSource !== 'model' || player.provider !== profile.provider || player.model !== profile.model || player.reasoning !== profile.reasoning) {
      throw new Error('Для этого цвета уже зарегистрирован другой профиль. Создайте новую партию или используйте исходный профиль.');
    }
    log(`Готовы: ${color === 'white' ? 'белые' : 'чёрные'} (${profile.provider}/${profile.model}).`);
  }
  while (state.status.state === 'active' || state.status.state === 'waiting') {
    if (state.status.state === 'active' && state.turn === color) {
      let move;
      try {
        move = await chooseModelMove(state, promptModel, { reportUsage });
      } catch (error) {
        state = await retry('/state');
        if (state.status.state !== 'active') break;
        throw error;
      }
      const revision = state.revision;
      const next = await submit(state, move, color);
      if (next.played) log(`${revision + 1}. ${move.san}`);
      state = next.state;
    } else {
      await pause(250);
      state = await retry('/state');
    }
  }
  if (!state.history) state = await retry('');
  log(`Партия завершена: ${state.status.reason} (${state.revision} полуходов).`);
  return state;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const { BASE: base = 'http://127.0.0.1:3000', ID: id, TOKEN: token } = process.env;
  const provider = process.env.LLM_PROVIDER ?? process.env.PI_PROVIDER;
  const model = process.env.LLM_MODEL ?? process.env.PI_MODEL;
  const reasoning = process.env.LLM_REASONING_LEVEL ?? process.env.PI_REASONING_LEVEL ?? 'low';
  if (!id || !token || !provider || !model || !thinkingLevels.test(reasoning)) {
    console.error('Укажите ID, TOKEN, LLM_PROVIDER и LLM_MODEL. LLM_REASONING_LEVEL задаёт уровень от off до max.');
    process.exitCode = 1;
  } else {
    try { await playGame({ base, id, token, profile: { provider, model, reasoning } }); }
    catch (error) { console.error(error.message); process.exitCode = 1; }
  }
}
