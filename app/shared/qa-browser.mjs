import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

export function createBrowser(label, timeout = 25_000) {
  const session = `voice-lab-${label}-${randomUUID()}`;
  const options = {
    timeout: timeout + 10_000,
    env: {
      ...process.env,
      AGENT_BROWSER_DEFAULT_TIMEOUT: String(timeout),
      AGENT_BROWSER_IDLE_TIMEOUT_MS: '60000',
    },
  };
  return async (...args) => {
    const commandOptions = args[0] === 'record' ? { ...options, timeout: 60_000 } : options;
    const result = await run('agent-browser', ['--session', session, '--json', ...args], commandOptions)
      .catch(error => error);
    if (result.code === 'ENOENT') throw new Error('Install agent-browser to run the Voice lab browser tests.');
    if (result.killed) throw new Error(`${args.slice(0, 2).join(' ')} exceeded its time limit.`);
    const stdout = result.stdout?.trim();
    if (!stdout) throw new Error(result.stderr?.trim() || result.message);
    const response = JSON.parse(stdout);
    const steps = Array.isArray(response) ? response : [response];
    const failure = steps.find(step => !step.success);
    if (failure || result.code) throw new Error(failure?.error || result.message || `${args[0]} failed.`);
    return response.data;
  };
}

export function createBrowserHelpers(browser, { screenshots } = {}) {
  const script = (fn, args) => `(${fn})(${args.map(arg => JSON.stringify(arg)).join(', ')})`;
  const page = async (fn, ...args) => (await browser('eval', script(fn, args))).result;
  const until = (fn, ...args) => browser('wait', '--fn', script(fn, args)).catch(error => {
    throw new Error(`${error.message} waiting for ${fn.name || String(fn)}`);
  });
  const wait = selector => browser('wait', selector).catch(error => {
    throw new Error(`${error.message} waiting for ${selector}`);
  });
  const click = selector => browser('click', selector);
  const press = key => browser('press', key);
  const text = selector => page(selector => document.querySelector(selector)?.textContent.trim(), selector);
  const texts = selector => page(selector => [...document.querySelectorAll(selector)].map(node => node.textContent.trim()), selector);
  const value = selector => page(selector => document.querySelector(selector)?.value, selector);
  const exists = selector => page(selector => Boolean(document.querySelector(selector)), selector);
  const count = selector => page(selector => document.querySelectorAll(selector).length, selector);
  const shown = selector => page(selector => Boolean(document.querySelector(selector)?.checkVisibility()), selector);
  async function viewport(width, height) {
    await browser('set', 'viewport', String(width), String(height));
    // Let the page rearrange first. Otherwise the next click can land where a button used to be.
    await page(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true)))));
  }
  const shot = name => screenshots && browser('screenshot', join(screenshots, `${name}.png`));
  const url = async () => (await browser('get', 'url')).url;
  return { script, page, until, wait, click, press, text, texts, value, exists, count, shown, viewport, shot, url };
}
