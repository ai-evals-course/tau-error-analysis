import { bindBackLink, bindThemeToggle, get, readFlag, rememberPreference, settingKeys, shownDatasets } from '../shared/preferences.mjs';
import { requestAnnotations } from './notes.js';

bindThemeToggle(get('theme-toggle'));
bindBackLink();

for (const input of document.querySelectorAll('.setting-row input')) {
  const key = settingKeys[input.name];
  input.checked = readFlag(key);
  input.addEventListener('change', () => {
    rememberPreference(key, String(input.checked));
    listDatasets(picker.value);
  });
}

function showScreen() {
  const options = location.hash === '#options';
  get('options-screen').hidden = !options;
  get('prompts-screen').hidden = options;
  for (const link of document.querySelectorAll('#settings-screens a')) {
    if ((link.hash === '#options') === options) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
}
for (const link of document.querySelectorAll('#settings-screens a')) {
  link.addEventListener('click', event => {
    event.preventDefault();
    history.replaceState(null, '', link.hash);
    showScreen();
  });
}
window.addEventListener('hashchange', showScreen);
showScreen();

// A prompt box. load and save each return { prompt, edited }. Saving null goes back to the default.
function promptForm(form, { load, save, resetQuestion }) {
  const text = form.querySelector('textarea');
  const [submit, reset] = form.querySelectorAll('button');
  const status = form.querySelector('.prompt-status');
  let saved = '';
  const changed = () => text.value.trim() !== saved;
  const canSave = () => Boolean(text.value.trim()) && changed();
  const say = (message, error = false) => {
    status.textContent = message;
    status.toggleAttribute('data-error', error);
  };
  async function run(task, message = '') {
    for (const control of form.elements) control.disabled = true;
    try {
      const result = await task();
      if (!result) return;
      text.value = saved = result.prompt;
      reset.hidden = !result.edited;
      say(message);
    } catch (error) {
      say(error.message, true);
    } finally {
      for (const control of form.elements) control.disabled = false;
      submit.disabled = !canSave();
    }
  }
  text.addEventListener('input', () => {
    submit.disabled = !canSave();
    say('');
  });
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (canSave()) void run(() => save(text.value), 'Saved.');
  });
  reset.addEventListener('click', () => {
    if (confirm(resetQuestion)) void run(() => save(null), 'Back to the default.');
  });
  return { load: () => run(load), changed };
}

const suggest = promptForm(get('suggest-prompt'), {
  load: () => requestAnnotations('/suggest-prompt'),
  save: prompt => requestAnnotations('/suggest-prompt', { method: 'PUT', body: { prompt } }),
  resetQuestion: 'Go back to the default Suggest notes prompt?',
});
void suggest.load();

const query = new URLSearchParams(location.search);
const picker = get('categorize-dataset');
const toPrompt = ({ instructions: prompt, edited }) => ({ prompt, edited });
const categorize = promptForm(get('categorize-prompt'), {
  load: async () => {
    const dataset = picker.value;
    const data = await requestAnnotations('/codes/' + dataset);
    return picker.value === dataset ? toPrompt(data) : null;
  },
  save: async text => toPrompt(await requestAnnotations('/codes/' + picker.value, { method: 'PUT', body: { action: 'instructions', text } })),
  resetQuestion: 'Go back to the default Categorize notes prompt? This also removes the lines the app added.',
});
let current;
picker.addEventListener('change', () => {
  if (categorize.changed() && !confirm('Discard your changes to this prompt?')) {
    picker.value = current;
    return;
  }
  current = picker.value;
  void categorize.load();
});
// Options can show or hide a dataset, so this runs again after each change there.
function listDatasets(wanted) {
  picker.replaceChildren(...shownDatasets().map(({ id, name }) => new Option(name, id, false, id === wanted)));
  if (picker.value === current) return;
  current = picker.value;
  void categorize.load();
}
listDatasets(query.get('dataset'));

window.addEventListener('beforeunload', event => {
  if (!suggest.changed() && !categorize.changed()) return;
  event.preventDefault();
  event.returnValue = '';
});
