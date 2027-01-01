export const codeKey = name => name.toLowerCase();
const reservedNames = ['all notes', 'uncategorized'];

export function codeName(value) {
  const name = typeof value === 'string' ? value.replaceAll('"', '').trim().replace(/\s+/g, ' ') : '';
  return name.length <= 64 && !reservedNames.includes(codeKey(name)) ? name : '';
}

// The code for a note that isn't about a failure. The treemap leaves it out.
export const notFailure = 'Not a failure';

export const defaultInstructions = `Name the kind of failure each note describes, in a few plain words.
Aim for about 5 to 10 categories in total.
If a note describes several failures, use the one that happened first.
If a note doesn't describe a failure, use the category "${notFailure}".`;

export const reviewGroupInstructions = `Group notes by shared failure. Give each group a noun phrase of at most three words. Name the missing step or UI element when relevant. Give distinct failures separate names.`;

const avoidLine = name => `Don't use the category "${name}".`;
const replaceLine = (next, old) => `Use "${next}" instead of "${old}".`;
const parseReplace = line => /^Use "([^"]+)" instead of "([^"]+)"\.$/.exec(line);
const parseAvoid = line => /^Don't use the category "([^"]+)"\.$/.exec(line);

// Keeps generated code rules consistent when codes are created, renamed, merged, or deleted.
export function updateInstructions(current, { use, replace, avoid } = {}) {
  const effectiveReplace = replace && codeKey(replace.from) !== codeKey(replace.to) ? replace : undefined;
  const lines = (current ?? defaultInstructions).split('\n');
  const kept = [];
  for (const entry of lines) {
    const rep = parseReplace(entry);
    const av = parseAvoid(entry);
    if (use && ((av && codeKey(av[1]) === codeKey(use)) || (rep && codeKey(rep[2]) === codeKey(use)))) continue;
    if (effectiveReplace) {
      if (av && codeKey(av[1]) === codeKey(effectiveReplace.from)) continue;
      if (rep && codeKey(rep[2]) === codeKey(effectiveReplace.from)) continue;
      if (rep && codeKey(rep[1]) === codeKey(effectiveReplace.from)) {
        if (codeKey(rep[2]) !== codeKey(effectiveReplace.to)) kept.push(replaceLine(effectiveReplace.to, rep[2]));
        continue;
      }
    }
    if (avoid && rep && (codeKey(rep[1]) === codeKey(avoid) || codeKey(rep[2]) === codeKey(avoid))) continue;
    kept.push(entry);
  }
  const candidate = effectiveReplace ? replaceLine(effectiveReplace.to, effectiveReplace.from) : avoid ? avoidLine(avoid) : undefined;
  let added;
  if (candidate && !kept.some(entry => codeKey(entry) === codeKey(candidate))) {
    kept.push(candidate);
    added = candidate;
  }
  return { text: kept.join('\n'), added };
}
