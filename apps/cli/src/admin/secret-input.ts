// SPDX-License-Identifier: Apache-2.0
// A storefront key enters the CLI through a no-echo prompt or stdin, never through argv or the environment.
import { UsageError } from './args.ts';

export interface SecretSource {
  /** Everything piped to stdin. */
  readStdin(): Promise<string>;
  /** Asks on the terminal without echo; undefined when there is no terminal. */
  prompt(label: string): Promise<string> | undefined;
}

const MAX_STDIN = 4096;

export const nodeSecretSource: SecretSource = {
  async readStdin() {
    let text = '';
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) {
      text += chunk;
      if (text.length > MAX_STDIN) throw new UsageError('The key on stdin is too long.');
    }
    return text;
  },
  prompt(label) {
    const stdin = process.stdin;
    if (!stdin.isTTY || typeof stdin.setRawMode !== 'function') return undefined;
    return new Promise<string>((resolve, reject) => {
      process.stderr.write(`${label}: `);
      let value = '';
      stdin.setRawMode(true);
      stdin.resume();
      stdin.setEncoding('utf8');
      const done = (): void => {
        stdin.setRawMode(false);
        stdin.pause();
        stdin.removeListener('data', onData);
        process.stderr.write('\n');
      };
      const onData = (chunk: string): void => {
        for (const ch of chunk) {
          if (ch === '\r' || ch === '\n') {
            done();
            resolve(value);
            return;
          }
          if (ch === '\u0003') {
            done();
            reject(new UsageError('Cancelled.'));
            return;
          }
          if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
          else if (ch >= ' ') value += ch;
        }
      };
      stdin.on('data', onData);
    });
  },
};

/** The key from stdin (`--key-stdin`) or a prompt. The value is only ever passed on in the request body. */
export async function readKey(source: SecretSource, fromStdin: boolean, label: string): Promise<string> {
  let text: string;
  if (fromStdin) {
    text = await source.readStdin();
  } else {
    const asked = source.prompt(label);
    if (asked === undefined) {
      throw new UsageError('There is no terminal to ask on. Pipe the key and pass --key-stdin.');
    }
    text = await asked;
  }
  const key = text.replace(/[\r\n]+$/, '');
  if (key === '') throw new UsageError('The key is empty.');
  if (key !== key.trim() || /\s/.test(key)) {
    throw new UsageError('The key must be one token without spaces or line breaks.');
  }
  return key;
}
