const CREDENTIAL_PATTERN =
  /(?:^|[^a-z0-9])(?:sk-|sk_|ghp_|github_pat_|gho_|ghu_|ghs_|ghr_|Bearer|eyJ)/i;

/**
 * Bounded diagnostic identifiers, excluding free text, URLs, paths and recognizable credentials.
 * `|` joins the call and item ids of OpenAI Responses tool calls.
 */
export function diagnosticIdentifier(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 160) return undefined;
  if (
    !/^[a-zA-Z0-9][a-zA-Z0-9_.:/|-]*$/.test(value) ||
    value.includes('://') ||
    /^[a-z]:\//i.test(value)
  )
    return undefined;
  if (CREDENTIAL_PATTERN.test(value)) return undefined;
  return value;
}

const PROVIDER_MODEL_IDENTIFIER_PATTERNS = [
  // CherryIn tier tags, e.g. deepseek/deepseek-v3.2(free)
  /^[a-zA-Z0-9][a-zA-Z0-9_.:/-]*\([a-zA-Z0-9._-]{1,16}\)$/,
  // Claude Code context tags, e.g. claude-opus-4-6[1m]
  /^[a-zA-Z0-9][a-zA-Z0-9_.:/-]*\[[a-zA-Z0-9._-]{1,16}\]$/,
  // Lanyun MaaS paths, explicitly anchored to /maas/ so local filesystem paths remain rejected
  /^\/maas\/[a-zA-Z0-9][a-zA-Z0-9_.:/-]*$/,
  // OpenRouter alias prefixes (~org/model); ~/... and ~user/nested/path home paths remain rejected
  /^~[a-zA-Z0-9][a-zA-Z0-9_-]*\/[a-zA-Z0-9][a-zA-Z0-9_.:-]*$/,
  // Vertex AI version suffixes (@default, @20250514, @001); email domains remain rejected
  /^[a-zA-Z0-9][a-zA-Z0-9_.:/-]*@(?:default|\d{6,8}|\d{3})$/,
];

/**
 * Bounded model identifiers, extending `diagnosticIdentifier` only for documented provider model
 * syntaxes while continuing to exclude emails, local paths, URLs, credentials and free text.
 */
export function diagnosticModelIdentifier(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 160) return undefined;
  if (
    value.includes('..') ||
    value.includes('://') ||
    /^[a-z]:\//i.test(value) ||
    CREDENTIAL_PATTERN.test(value)
  )
    return undefined;
  const standard = diagnosticIdentifier(value);
  if (standard !== undefined) return standard;
  return PROVIDER_MODEL_IDENTIFIER_PATTERNS.some((pattern) => pattern.test(value))
    ? value
    : undefined;
}
