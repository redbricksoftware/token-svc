import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CHILD = fileURLToPath(new URL('../../test-support/noRoute.child.mjs', import.meta.url));

describe('no route to a pinned address (runner-225-01)', () => {
  const clients = ['undici https', 'undici http'];
  it.each(
    clients.flatMap((client) => [
      [client, '1'],
      [client, '2'],
    ]),
  )(
    '%s, %s address(es): the caller gets the error and the process lives',
    (client, count) => {
      const { status, stdout, stderr } = spawnSync(process.execPath, [CHILD, client, count], { encoding: 'utf8', env: { PATH: process.env.PATH, NODE_ENV: 'test' }, timeout: 20_000 });
      expect({ status, outcome: stdout.trim(), stderr: status === 0 ? '' : stderr }).toEqual({ status: 0, outcome: 'ENETUNREACH', stderr: '' });
    },
    30_000,
  );
});
