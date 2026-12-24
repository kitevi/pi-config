'use strict';
// Runs one Playwright script for pi's `browser` tool, then ends. Nothing has to be cleaned up later, because the
// operating system releases every link when a process dies:
//   pi -> this process: stdin, which ends when pi quits, crashes or is killed.
//   this process -> Chromium: Playwright's debugging pipe; Chromium quits when it closes.
//   the limit on open browsers: a port on 127.0.0.1, held while this process lives.
const { execFileSync } = require('node:child_process');
const { createRequire } = require('node:module');
const { createServer } = require('node:net');
const { join } = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { stripVTControlCharacters } = require('node:util');
const vm = require('node:vm');
const { Worker } = require('node:worker_threads');

const PLAYWRIGHT = process.argv[2];
const BROWSERS_AT_ONCE = 2;
const FIRST_PORT = 27311;
const PORT_WAIT_MS = 60_000;
/** Playwright waits 30 seconds for a missing button; a model should hear about it sooner. */
const ACTION_TIMEOUT_MS = 10_000;
/** For a script whose time is up to say so and end. */
const GRACE_MS = 5_000;
const PAGE_CHARS = 4_000;

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  input += chunk;
  if (input.endsWith('\n')) main(JSON.parse(input));
});
process.stdin.on('close', () => process.exit(1));
// A script stuck in an endless loop blocks this thread, so a second one watches pi and the script's time as well.
const watcher = new Worker(
  `const pi = process.ppid;
  let deadline = Infinity;
  require('node:worker_threads').parentPort.on('message', (ms) => { deadline = Date.now() + ms; });
  setInterval(() => {
    try { process.kill(pi, 0); if (process.ppid === pi && Date.now() < deadline) return; } catch {}
    process.kill(process.pid, 'SIGKILL');
  }, 1000);`,
  { eval: true },
);

let page;

async function main({ script, timeoutMs }) {
  process.on('uncaughtException', fail);
  process.on('unhandledRejection', fail);
  try {
    // The inner block lets a script declare its own `page` or `browser`.
    const run = new vm.Script(`(async (page, context, browser, devices, require) => {{\n${script}\n}})`, {
      filename: 'script.js',
      lineOffset: -1,
      importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
    }).runInThisContext();
    await waitForTurn();
    const playwright = require(PLAYWRIGHT);
    const browser = await launch(playwright.chromium);
    // The script's time starts here, because the launch may have had to download Chromium.
    setTimeout(() => fail(`The script was stopped after ${timeoutMs / 1000} seconds.`), timeoutMs);
    watcher.postMessage(timeoutMs + GRACE_MS);
    const context = await browser.newContext();
    context.setDefaultTimeout(ACTION_TIMEOUT_MS);
    context.setDefaultNavigationTimeout(3 * ACTION_TIMEOUT_MS);
    page = await context.newPage();
    const local = createRequire(join(process.cwd(), 'script.js'));
    const load = (name) => (/^(playwright(-core)?|@playwright\/test)$/.test(name) ? playwright : local(name));
    const value = await run(page, context, browser, playwright.devices, load);
    end(0, value === undefined || typeof value === 'string' ? value : JSON.stringify(value, null, 1));
  } catch (error) {
    fail(error);
  }
}

/** Starts Chromium, and fetches it first when it is not there: at the first call, and after a Playwright update. */
async function launch(chromium) {
  // Some Linux systems refuse Chromium's own sandbox; Playwright's default is to run without it.
  const start = () => chromium.launch({ chromiumSandbox: true }).catch(() => chromium.launch());
  return start().catch(() => {
    const install = [join(PLAYWRIGHT, 'cli.js'), 'install', '--only-shell', 'chromium'];
    execFileSync(process.execPath, install, { stdio: ['ignore', 'ignore', 'pipe'] });
    return start();
  });
}

/** Takes one of the ports, or waits until another pi session's script ends. After a minute, one browser too many beats none. */
async function waitForTurn() {
  for (const deadline = Date.now() + PORT_WAIT_MS; Date.now() < deadline; await sleep(100 + Math.random() * 100)) {
    for (let port = FIRST_PORT; port < FIRST_PORT + BROWSERS_AT_ONCE; port++) {
      const free = await new Promise((resolve) => {
        createServer().once('error', () => resolve(false)).listen(port, '127.0.0.1', () => resolve(true));
      });
      if (free) return;
    }
  }
}

/** Says what went wrong and in which line, and shows the page, so that the next script can do better. */
async function fail(error) {
  if (process.exitCode) return;
  process.exitCode = 1;
  const text = stripVTControlCharacters(String(error?.stack ?? error)).split('\n');
  const tree = await page?.locator('body').ariaSnapshot({ timeout: 2_000 }).catch(() => '');
  end(1, [
    ...text.filter((line) => !/^\s+at /.test(line) || line.includes('script.js')),
    ...(page ? [`The page is ${page.url()}:`, tree.slice(0, PAGE_CHARS)] : []),
  ].join('\n'));
}

/** Leaving is enough: Playwright then stops Chromium and deletes its profile. */
function end(code, text) {
  process.stdout.write(text === undefined ? '' : `${text}\n`, () => process.exit(code));
}
