import { normalizeAnswerKey } from './answers.mjs';

// Whole affirmative receipt grammar shared by generated form adapters.
const receiptPattern = /^(?:application received|(?:your )?application (?:was |has been )?successfully submitted|thank you for applying)[.!]?(?:\s+confirmation\s+[a-z0-9-]+[.!]?)?$/i;

export const supportedReceipt = text => typeof text === 'string' && receiptPattern.test(text.replace(/\s+/g, ' ').trim());

export const receiptExpression = receiptPattern.source;

// Inspect the whole visible committed document, including status outside the
// configured receipt node. Conflicting evidence cannot confirm a send.
export function receiptConflict(pattern) {
  const affirmative = new RegExp(pattern, 'i');
  const blocks = new Set();
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const parent = walker.currentNode.parentElement;
    if (!parent || !walker.currentNode.textContent.trim() ||
        parent.closest('nav,header,footer,a,button,script,style,noscript,template') ||
        !parent.getClientRects().length || getComputedStyle(parent).visibility !== 'visible') continue;
    blocks.add(parent.closest('p,h1,h2,h3,h4,h5,h6,li,div,main,[role="status"],[role="alert"]') || parent);
  }
  // Only the bounded affirmative grammar establishes a status. Any additional
  // application/submission clause outside that grammar is unsupported evidence,
  // even when an example success heading appears elsewhere on the page.
  return [...blocks].some(block => block.innerText.split(/\n|(?<=[.!?])\s+/).some(raw => {
    const clause = raw.replace(/\s+/g, ' ').trim();
    return /\b(?:application|submission)\b/i.test(clause) && !affirmative.test(clause);
  }));
}

export function requireDeclarations(declarations, answers) {
  for (const statement of declarations) {
    const key = normalizeAnswerKey(statement);
    if (answers[key] !== true) throw new Error('Submission declaration requires its own recorded approval');
  }
}
