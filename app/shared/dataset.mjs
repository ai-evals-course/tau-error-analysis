import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readdirSync } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = 'hamel/tau-error-analysis';
const revision = '2893f5d77680a2132bc774e40be6cc7ee967acc4';

const root = fileURLToPath(new URL('../../', import.meta.url));
const isVersion = name => /^[0-9a-f]{40}$/.test(name);
const versions = data => existsSync(data) ? readdirSync(data).filter(isVersion) : [];
const needed = ['voice/metadata.jsonl', 'text/retail.json', 'text/airline.json'];

// The folder to read. If the current version couldn't be downloaded, an older one still opens.
export function datasetFolder({ data = join(root, 'data'), version = revision, override = process.env.DATASET_DIR } = {}) {
  if (override) return override;
  const found = versions(data);
  return join(data, found.includes(version) ? version : found[0] ?? version);
}

function advice(error, env) {
  if (error.code === 'ENOENT') return 'uv isn’t installed. Get it from https://docs.astral.sh/uv/getting-started/installation/, open a new terminal and try again.';
  const tokens = ['HF_TOKEN', 'HUGGING_FACE_HUB_TOKEN'].filter(name => env[name]).join(' ');
  return 'Hugging Face’s message is above. ' + (tokens
    ? 'Your terminal sets a Hugging Face token, and an old one blocks the download even if you’re logged in. Run "unset ' + tokens + '" and try again.'
    : 'Check your internet connection and try again. It picks up where it stopped.');
}

// Downloads the current version into its own folder. A folder only gets its final name once everything is there.
export async function downloadDataset({
  data = join(root, 'data'), version = revision, command = 'uvx', env = process.env, log = console.error,
} = {}) {
  if (env.DATASET_DIR || versions(data).includes(version)) return;
  const partial = join(data, version + '.partial');
  log('Downloading the traces from Hugging Face, about 300 MB. This only happens once.');
  try {
    await mkdir(partial, { recursive: true });
    const download = spawn(command, ['--from', 'huggingface_hub', 'hf', 'download', repo, '--repo-type', 'dataset', '--revision', version,
      '--include', 'voice/*', '--include', 'text/*', '--local-dir', partial], { stdio: ['ignore', 2, 2], env });
    const [code] = await once(download, 'exit');
    if (code !== 0) throw new Error('The download stopped.');
    if (!needed.every(file => existsSync(join(partial, file)))) throw new Error('The download is missing files.');
    await rm(join(partial, '.cache'), { recursive: true, force: true });
    await rename(partial, join(data, version));
  } catch (error) {
    log('Couldn’t download the traces. ' + advice(error, env) + '\nOpening with what you have.');
    return;
  }
  for (const name of readdirSync(data)) {
    if (name !== version && isVersion(name.replace(/\.partial$/, ''))) await rm(join(data, name), { recursive: true, force: true });
  }
}
