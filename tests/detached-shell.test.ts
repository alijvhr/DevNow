import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { test, type TestContext } from 'node:test';
import { WebSocket } from 'ws';

import { handleShellConnection } from '@/modules/websocket/services/shell-websocket.service.js';

function createFakeSocket() {
  const socket = new EventEmitter() as EventEmitter & {
    readyState: number;
    frames: string[];
    send: (data: string) => void;
  };
  socket.readyState = WebSocket.OPEN;
  socket.frames = [];
  socket.send = (data: string) => socket.frames.push(data);
  return socket;
}

function createFakePty() {
  let dataListener: ((data: string) => void) | null = null;
  let exitListener: ((event: { exitCode: number; signal?: number }) => void) | null = null;

  return {
    killed: false,
    onData(listener: (data: string) => void) {
      dataListener = listener;
      return { dispose: () => undefined };
    },
    onExit(listener: (event: { exitCode: number; signal?: number }) => void) {
      exitListener = listener;
      return { dispose: () => undefined };
    },
    emitData(data: string) {
      dataListener?.(data);
    },
    emitExit() {
      exitListener?.({ exitCode: 0 });
    },
    write() {},
    resize() {},
    kill() {
      this.killed = true;
    },
  };
}

const MINUTE_MS = 60 * 1000;

/**
 * Starts a plain shell on a fake pty with the clock and timers mocked, so a
 * test can detach it and step through the 30 minute timeout.
 */
function startShellWithMockedClock(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const log = t.mock.method(console, 'log', () => undefined);

  const pty = createFakePty();
  const dependencies = {
    resolveProviderSessionId: () => null,
    spawnPty: () => pty as never,
  };
  // The mocked clock starts at 0 in every test, so a time-based id would repeat.
  const initMessage = JSON.stringify({
    type: 'init',
    projectPath: process.cwd(),
    sessionId: `detached-${randomUUID()}`,
    hasSession: false,
    provider: 'plain-shell',
    isPlainShell: true,
    initialCommand: 'test-command',
  });

  const attach = () => {
    const socket = createFakeSocket();
    handleShellConnection(socket as never, dependencies, 'fixture-user');
    socket.emit('message', initMessage);
    return socket;
  };

  t.after(() => {
    // Drops the session from the module's registry so tests stay independent.
    pty.emitExit();
  });

  return {
    pty,
    attach,
    socket: attach(),
    tick: (milliseconds: number) => t.mock.timers.tick(milliseconds),
    cleanupLogs: () =>
      log.mock.calls
        .map((call) => String(call.arguments[0]))
        .filter((line) => line.includes('Ending detached shell session')),
  };
}

test('a detached pty that stays quiet is ended after 30 minutes', (t) => {
  const shell = startShellWithMockedClock(t);

  shell.socket.emit('close');
  shell.tick(30 * MINUTE_MS - 1);
  assert.equal(shell.pty.killed, false);
  assert.deepEqual(shell.cleanupLogs(), []);

  shell.tick(1);
  assert.equal(shell.pty.killed, true);
  assert.equal(shell.cleanupLogs().length, 1);
  assert.match(shell.cleanupLogs()[0], /30 minutes without a client or output/);
});

test('output from a detached pty restarts its countdown', (t) => {
  const shell = startShellWithMockedClock(t);

  shell.socket.emit('close');
  shell.tick(20 * MINUTE_MS);
  shell.pty.emitData('still working');

  // 40 minutes after the detach, but only 20 after the last output.
  shell.tick(20 * MINUTE_MS);
  assert.equal(shell.pty.killed, false);

  shell.tick(10 * MINUTE_MS - 1);
  assert.equal(shell.pty.killed, false);

  shell.tick(1);
  assert.equal(shell.pty.killed, true);
});

test('a detached pty that keeps producing output is not ended', (t) => {
  const shell = startShellWithMockedClock(t);

  shell.socket.emit('close');
  for (let step = 0; step < 24; step += 1) {
    shell.tick(25 * MINUTE_MS);
    shell.pty.emitData(`progress ${step}`);
  }

  assert.equal(shell.pty.killed, false);

  // Once it goes quiet it gets the usual 30 minutes and no more.
  shell.tick(30 * MINUTE_MS);
  assert.equal(shell.pty.killed, true);
});

test('output from before the detach does not shorten the timeout', (t) => {
  const shell = startShellWithMockedClock(t);

  shell.pty.emitData('last output while attached');
  shell.tick(29 * MINUTE_MS);
  shell.socket.emit('close');

  shell.tick(30 * MINUTE_MS - 1);
  assert.equal(shell.pty.killed, false);

  shell.tick(1);
  assert.equal(shell.pty.killed, true);
});

test('reattaching cancels the cleanup and replays what the pty printed meanwhile', (t) => {
  const shell = startShellWithMockedClock(t);

  shell.socket.emit('close');
  shell.tick(20 * MINUTE_MS);
  shell.pty.emitData('printed-while-detached');

  const returningSocket = shell.attach();
  assert.ok(returningSocket.frames.some((frame) => frame.includes('printed-while-detached')));

  shell.tick(24 * 60 * MINUTE_MS);
  assert.equal(shell.pty.killed, false);

  // A later detach starts a fresh countdown.
  returningSocket.emit('close');
  shell.tick(30 * MINUTE_MS - 1);
  assert.equal(shell.pty.killed, false);
  shell.tick(1);
  assert.equal(shell.pty.killed, true);
});
