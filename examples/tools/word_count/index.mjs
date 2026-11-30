// An example of a user's own tool, tool format 1 (docs/tools.md).
// The harness imports this module at its start. It exports one async function for each
// operation in tool.json, with the operation's name. Each function gets the input and a context:
// { missionId, dataDir, credentials, signal }. It returns a text, or { text, isError: true }.

import { createHmac } from 'node:crypto';
import { appendFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

const KEY = 'credential:word_count.key';

/** A read operation: it changes nothing. A mission can let it run with no approval. */
export async function count_words(input) {
  const words = String(input.text).trim().split(/\s+/).filter((w) => w !== '');
  return `The text has ${words.length} words.`;
}

/** A change operation: it writes a file. A mission usually sets it to Ask, so the user approves each call. */
export async function save_count(input, context) {
  if (!Number.isInteger(input.count) || input.count < 0) {
    return { text: 'count must be a whole number of 0 or more.', isError: true };
  }
  const key = context.credentials[KEY];
  if (key === undefined) return { text: `The credential ${KEY} has no value.`, isError: true };
  const date = new Date().toISOString().slice(0, 10);
  const label = String(input.label ?? '').replace(/[\r\n,]/g, ' ').slice(0, 80);
  // The receipt shows that this tool wrote the line. It is made with the key and never shows the key.
  const receipt = createHmac('sha256', key).update(`${date},${input.count},${label}`).digest('hex').slice(0, 16);
  await mkdir(context.dataDir, { recursive: true });
  await appendFile(join(context.dataDir, 'word-counts.csv'), `${date},${input.count},${label},${receipt}\n`);
  return `Saved the count ${input.count} with the receipt ${receipt}.`;
}
