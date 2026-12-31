import { element, get } from '../shared/preferences.mjs';
import { formatCall } from '../shared/text.mjs';

function checks(title, rows) {
  if (!rows?.length) return [];
  const list = element('ul', 'checks');
  list.append(...rows.map(({ met, text, why }) => {
    const row = element('li', '', text);
    row.dataset.met = met;
    row.prepend(element('span', 'visually-hidden', met ? 'Met: ' : 'Not met: '));
    if (why) row.append(element('p', '', why));
    return row;
  }));
  return [element('h4', '', title), list];
}

function bullets(title, items) {
  if (!items?.length) return [element('p', '', title + ': none')];
  const list = element('ul');
  list.append(...items.map(item => element('li', '', item)));
  return [element('h4', '', title), list];
}

const plain = why => why?.replace(/^\[\w+\] /, '');

export function showDetails({ script, persona, grade, audit, storeBug }) {
  const box = get('trace-script');
  box.open = false;
  box.hidden = !script;
  if (script) {
    const terms = [
      ['Wants', script.reason_for_call],
      ['Knows', script.known_info],
      ['Doesn’t know', script.unknown_info],
      ['Behavior', [...new Set([persona, script.task_instructions])].filter(text => text && text !== '.').join('\n')],
    ].filter(([, text]) => text);
    box.querySelector('dl').replaceChildren(...terms.flatMap(([title, text]) => [element('dt', '', title), element('dd', '', text)]));
    box.querySelector('dl').scrollTop = 0;
  }

  get('instructor-notes').hidden = !grade;
  if (grade) showGrade(grade, storeBug);
  showAudit(audit);
}

function fill(panel, parts) {
  panel.open = false;
  panel.querySelector('div').replaceChildren(...parts.filter(Boolean));
}

function showGrade({ reward, db_check: store, action_checks: actions, nl_assertions: assertions, communicate_checks: facts }, storeBug) {
  const panel = get('benchmark-grade');
  const pill = panel.querySelector('.grade-pill');
  pill.dataset.passed = reward === 1;
  pill.textContent = reward === 1 ? 'Pass' : 'Fail';
  fill(panel, [
    store && element('p', '', store.db_match ? 'The store ended up as expected.' : 'The store didn’t end up as expected.'),
    storeBug && element('p', '', 'tau2’s store has a bug when one call changes several items, and this conversation hit it. The grade may be wrong.'),
    ...checks('What the agent had to say', [
      ...(assertions ?? []).map(row => ({ met: row.met, text: row.nl_assertion, why: plain(row.justification) })),
      ...(facts ?? []).map(row => ({ met: row.met, text: 'Tell the customer: ' + row.info, why: plain(row.justification) })),
    ]),
    ...checks('Tool calls in tau2’s answer key', (actions ?? []).map(row =>
      ({ met: row.action_match, text: formatCall(row.action.name, row.action.arguments) }))),
  ]);
}

function showAudit(audit) {
  const panel = get('auditor-notes');
  panel.hidden = !audit;
  if (!audit) return;
  fill(panel, [
    element('p', '', 'An AI listened to this call. It can be wrong.'),
    ...bullets('Agent errors', audit.agent_errors), ...bullets('Customer problems', audit.customer_problems),
    element('p', '', ['Realism: ' + (audit.realism_of_10 ?? '?') + ' of 10', audit.agent_accent && 'Agent’s accent: ' + audit.agent_accent]
      .filter(Boolean).join(' · ')),
  ]);
}
