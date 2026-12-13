import { normalizeAnswerKey } from './answers.mjs';

// A displayed answer is usable only with one enabled, unique transport value.
export function approvedChoice(options, answer) {
  const approved = typeof answer === 'boolean' ? (answer ? 'yes' : 'no') : String(answer);
  const normalized = value => value.normalize('NFKC').trim().toLowerCase();
  const matching = options.filter(option => !option.disabled && option.value !== '' &&
    normalized(option.label) === normalized(approved));
  if (matching.length !== 1) throw new Error('No unique approved answer for a form choice');
  if (options.filter(option => option.value === matching[0].value).length !== 1) {
    throw new Error('Approved choice has an ambiguous transport value');
  }
  return matching[0];
}

// Preserve the established explicit Germany alias without trusting an unknown label.
export function mappedChoiceQuestion(label, requested, recognized) {
  if (typeof label !== 'string' || typeof requested !== 'string' || !requested) return false;
  const normalized = normalizeAnswerKey(label);
  return recognized === requested || (requested === 'work_authorization' && normalized === 'authorized_to_work_in_germany');
}

// A native checkbox submits its value only when checked. A negative or opaque
// transport value cannot stand for an affirmative answer to its own question.
export function approvedCheckbox(control, answer) {
  if (typeof answer !== 'boolean' || !/^(?:on|yes|true|1)$/i.test(control.value)) {
    throw new Error('Checkbox does not have an unambiguous affirmative transport value');
  }
  return answer;
}
