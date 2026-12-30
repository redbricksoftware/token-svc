import { findAllowedHost, isBlockedForAllowedHost, parseAllowedHosts } from './allowedHosts.js';

const listed = (url: string, list: string) => findAllowedHost(new URL(url), parseAllowedHosts(list)) !== undefined;

describe('parseAllowedHosts', () => {
  it.each([undefined, '', ' ', ' , '])('has nothing for %j', (raw) => {
    expect(parseAllowedHosts(raw)).toEqual([]);
  });

  it('reads names and addresses, with and without a port', () => {
    expect(parseAllowedHosts(' Billing_App:3000, hooks.corp. ,10.0.4.7,[FD12:0::7]:8443,[fd12::8],localhost:1,127.0.0.1,')).toEqual([
      { host: 'billing_app', port: 3000 },
      { host: 'hooks.corp', port: null },
      { host: '10.0.4.7', port: null },
      { host: 'fd12::7', port: 8443 },
      { host: 'fd12::8', port: null },
      { host: 'localhost', port: 1 },
      { host: '127.0.0.1', port: null },
    ]);
  });

  it.each([
    'http://app:3000', 'app/hook', '*', '*.corp', '.corp', 'app:', 'app:0', 'app:65536', 'app:x', 'a b', 'user@app', 'app?x', 'bücher.example',
    '10.0.0.0/8', '10.1', '0x0a000001', '167772161', '010.0.0.1', '10.0.0.256', '1.2.3.4.5', 'fd12::7', 'fd12::7:8443', '[fd12::7', '[app]:3000', '[10.0.0.1]',
  ])('refuses %s', (entry) => {
    expect(() => parseAllowedHosts(`ok:80,${entry}`)).toThrow(`'${entry}'`);
  });

  it.each(['169.254.169.254', '169.254.1.1:80', '[fe80::1]', '[fd00:ec2::254]', '[fd20:ce::254]', '[fd00:c1::a9fe:a9fe]', '[fd00:42::42]', '100.100.100.200', '168.63.129.16', '192.0.0.192', '0.0.0.0', '[::]', '224.0.0.1', '255.255.255.255', '[::ffff:10.0.0.1]', '[64:ff9b::a00:1]'])(
    'never opens %s',
    (entry) => {
      expect(() => parseAllowedHosts(entry)).toThrow('cannot be allowed');
    },
  );
});

describe('findAllowedHost', () => {
  it.each([
    ['http://app:3000/x', 'app:3000'],
    ['http://APP.:3000/x', 'app:3000'],
    ['http://app/x', 'app:80'],
    ['https://app/x', 'app:443'],
    ['https://app:9/x', 'app'],
    ['http://10.0.4.7/', '10.0.4.7'],
    ['http://167773191/', '10.0.4.7'], // the same address in another form
    ['http://[fd12:0:0::7]/', '[fd12::7]'],
  ])('%s is on %s', (url, list) => {
    expect(listed(url, list)).toBe(true);
  });

  it.each([
    ['http://app:3001/', 'app:3000'],
    ['https://app/', 'app:80'],
    ['http://app/', 'app:443'],
    ['http://x.app:3000/', 'app:3000'],
    ['http://app.corp:3000/', 'app:3000'],
    ['http://xapp:3000/', 'app:3000'],
    ['http://10.0.4.8/', '10.0.4.7'],
    ['http://app@evil.example:3000/', 'app:3000'],
    ['http://app/', ''],
  ])('%s is not on %j', (url, list) => {
    expect(listed(url, list)).toBe(false);
  });
});

describe('isBlockedForAllowedHost', () => {
  const [name, local, v4] = parseAllowedHosts('app,localhost,127.0.0.1');

  it.each(['93.184.216.34', '10.0.0.1', '172.16.0.1', '172.31.255.255', '192.168.1.1', '100.64.0.1', 'fd12::7', '2606:4700::1'])('lets a listed name have %s', (ip) => {
    expect(isBlockedForAllowedHost(ip, name)).toBe(false);
  });

  it.each([
    '169.254.169.254', '169.254.170.2', 'fe80::1', 'fd00:ec2::254', 'fd00:ec2::23', 'fd20:ce::254', 'fd00:c1::a9fe:a9fe', 'fd00:42::42', '100.100.100.200', '168.63.129.16', '192.0.0.192',
    '0.0.0.0', '::', '224.0.0.1', 'ff02::1', '240.0.0.1', '198.18.0.1', '::ffff:10.0.0.1', '::ffff:169.254.169.254', '::a00:1', '64:ff9b::a9fe:a9fe', '2002:a00:1::', 'not-an-ip',
  ])('never lets a listed host have %s', (ip) => {
    for (const host of [name, local, v4]) expect(isBlockedForAllowedHost(ip, host)).toBe(true);
  });

  it('lets only an entry that names this machine have a loopback address', () => {
    for (const ip of ['127.0.0.1', '127.8.8.8', '::1']) {
      expect([name, local, v4].map((host) => isBlockedForAllowedHost(ip, host))).toEqual([true, false, false]);
    }
  });
});
