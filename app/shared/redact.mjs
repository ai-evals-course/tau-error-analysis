const secretFields = /^(authorization|proxy[-_]authorization|openai[-_]api[-_]key|x[-_]api[-_]key|api[-_]key|client[-_]secret|access[-_]token|refresh[-_]token|headers|credentials)$/i;
// API keys and account IDs. Account IDs are long, so notes that say "user-experience" keep their words.
const secrets = /\bsk-[\w-]{16,}|\b(?:user|org)-[A-Za-z0-9]{20,}|\bproj_[A-Za-z0-9]{16,}/g;

export function traceJson(payload, key) {
  return JSON.stringify(payload, (name, value) => {
    if (secretFields.test(name)) return '[redacted]';
    if (typeof value !== 'string') return value;
    const clean = key ? value.replaceAll(key, '[redacted]') : value;
    return clean.replace(secrets, '[redacted]');
  });
}
