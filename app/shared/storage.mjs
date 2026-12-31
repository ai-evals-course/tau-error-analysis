import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import util from 'node:util';

export const localRoot = process.env.LOCAL_DIR ? resolve(process.env.LOCAL_DIR) : fileURLToPath(new URL('../../.local/', import.meta.url));
export const captureRoot = join(localRoot, 'captures');

export async function getEnv(name) {
  const value = process.env[name]?.trim();
  if (value) return value;
  try {
    return util.parseEnv(await readFile(join(localRoot, '.env.local'), 'utf8'))[name]?.trim() || undefined;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

export const getKey = () => getEnv('OPENAI_API_KEY');
export const rejectedKey = 'OpenAI rejected your key. Check OPENAI_API_KEY in .local/.env.local. If your shell also sets OPENAI_API_KEY, the app uses that one.';
