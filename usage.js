export const requiredTokenFields = ['input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens'];
const optionalTokenFields = ['reasoning', 'imageOutput', 'cacheWrite1h'];
const tokenFields = [...requiredTokenFields, ...optionalTokenFields];
const isCount = (value) => Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000_000;

export function readTokenUsage(usage) {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage) || requiredTokenFields.some((field) => !isCount(usage[field])) ||
      optionalTokenFields.some((field) => Object.hasOwn(usage, field) && !isCount(usage[field]))) return null;
  const tokens = Object.fromEntries(tokenFields.filter((field) => Object.hasOwn(usage, field)).map((field) => [field, usage[field]]));
  if (tokens.totalTokens !== tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite ||
      (tokens.reasoning ?? 0) + (tokens.imageOutput ?? 0) > tokens.output ||
      (tokens.cacheWrite1h ?? 0) > tokens.cacheWrite) return null;
  return tokens;
}

export function summarizeUsage(reports) {
  const stats = { attempts: 0, withUsage: 0, messages: 0, valid: 0, invalid: 0, error: 0, tokens: {}, reported: {} };
  for (const { outcome, usages } of Object.values(reports ?? {})) {
    stats.attempts++;
    stats[outcome]++;
    if (usages.length) stats.withUsage++;
    for (const usage of usages) {
      stats.messages++;
      for (const [field, count] of Object.entries(usage)) {
        stats.tokens[field] = (stats.tokens[field] ?? 0) + count;
        stats.reported[field] = (stats.reported[field] ?? 0) + 1;
      }
    }
  }
  return stats;
}
