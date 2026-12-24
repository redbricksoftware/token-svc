/**
 * A process on a machine without a route to the pinned address: connect() fails at
 * once, before it returns. Only DNS and the call into the kernel are replaced, so
 * this needs no network and sends nothing. The spec runs it, because what it is
 * about (an uncaught error) would end jest too. (runner-225-01)
 */
import { readFileSync } from 'node:fs';
import dns from 'node:dns/promises';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import { constants } from 'node:os';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const V6 = { address: '3000::1', family: 6 };
const V4 = { address: '203.0.114.1', family: 4 };
const [, , client, count] = process.argv;
dns.lookup = () => Promise.resolve(count === '1' ? [V6] : [V6, V4]);
syncBuiltinESMExports();

const { TCP } = process.binding('tcp_wrap');
TCP.prototype.connect = TCP.prototype.connect6 = () => -constants.errno.ENETUNREACH;

// Our sources are TypeScript that imports './x.js'.
registerHooks({
  resolve: (name, context, next) => next(name.startsWith('.') && context.parentURL?.endsWith('.ts') ? name.replace(/\.js$/, '.ts') : name, context),
  load(url, context, next) {
    if (!url.endsWith('.ts')) return next(url, context);
    const options = { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023 };
    return { format: 'module', shortCircuit: true, source: ts.transpileModule(readFileSync(fileURLToPath(url), 'utf8'), { compilerOptions: options }).outputText };
  },
});

const { fetchPinned } = await import('../src/shared/fetch-pinned.ts');
const CLIENTS = {
  'undici https': () => fetchPinned('https://acme.example/', {}, async () => undefined),
  'undici http': () => fetchPinned('http://acme.example/', {}, async () => undefined),
};

const codeOf = (e) => e.code ?? (e.cause ? codeOf(e.cause) : e.message);
const outcome = await CLIENTS[client]().then(() => 'connected', codeOf);
// Leave time for a late uncaught error.
setTimeout(() => console.log(outcome), 100);
