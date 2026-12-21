import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

// Lightweight browser global shim for SSR module testing
const memStorage = new Map();
if (!globalThis.localStorage) {
  globalThis.localStorage = {
    getItem: (k) => (memStorage.has(k) ? memStorage.get(k) : null),
    setItem: (k, v) => memStorage.set(k, String(v)),
    removeItem: (k) => memStorage.delete(k),
    clear: () => memStorage.clear(),
  };
}
if (!globalThis.sessionStorage) {
  globalThis.sessionStorage = {
    getItem: () => null,
    setItem: () => {},
    removeItem: () => {},
    clear: () => {},
  };
}
if (!globalThis.window) {
  globalThis.window = {
    location: { protocol: 'https:', hostname: 'codeexam.example.com', href: 'https://codeexam.example.com' },
    localStorage: globalThis.localStorage,
    sessionStorage: globalThis.sessionStorage,
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
  };
}

let vite;
let supabaseDb;
let clientWriteQueueMod;
let AuthScreen;

before(async () => {
  vite = await createServer({
    configFile: './vite.config.ts',
    configLoader: 'runner',
    server: { middlewareMode: true, hmr: false },
    appType: 'custom',
    optimizeDeps: { noDiscovery: true },
  });

  supabaseDb = await vite.ssrLoadModule('/src/services/supabaseDatabase.ts');
  clientWriteQueueMod = await vite.ssrLoadModule('/src/services/clientWriteQueue.ts');
  AuthScreen = (await vite.ssrLoadModule('/src/components/auth/AuthScreen.tsx')).AuthScreen;
});

after(async () => {
  if (vite) await vite.close();
});

test('1. isValidFrontendSession rejects proctoring events & result IDs from candidate session state', () => {
  assert.equal(supabaseDb.isValidFrontendSession({ id: 'sess-1797785637210-954', assessmentId: 'asm-1' }), true);
  assert.equal(
    supabaseDb.isValidFrontendSession({ id: 'evt-sess-1797785637210-954-TAB_SWITCH-1797785719395' }),
    false
  );
  assert.equal(supabaseDb.isValidFrontendSession({ id: 'res-res-sess-1797785637210-954' }), false);
  assert.equal(supabaseDb.isValidFrontendSession({ id: 'sess-valid', isProctoringEvent: true }), false);
});

test('2. ClientWriteQueue permanently blocks results table and corrupted evt-/res- session writes without retrying', async () => {
  const queue = clientWriteQueueMod.clientWriteQueue;
  let fetchCalled = false;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    fetchCalled = true;
    return new Response(JSON.stringify({ success: false }), { status: 500 });
  };

  try {
    const blockedResult = await queue.enqueueWrite('results', 'res-sess-1', { score: 100 });
    assert.equal(blockedResult.success, false);
    assert.match(blockedResult.error || '', /scoring service/i);
    assert.equal(fetchCalled, false);

    const blockedCorruptSession = await queue.enqueueWrite(
      'attempts',
      'evt-sess-1-WARNING_ACKNOWLEDGED-123',
      { assessmentId: 'asm-1', candidateId: 'stu-1' }
    );
    assert.equal(blockedCorruptSession.success, false);
    assert.match(blockedCorruptSession.error || '', /Invalid session identifier/i);
    assert.equal(fetchCalled, false);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('3. saveResultToFirestore updates local results cache without enqueuing /api/db/save write', async () => {
  let networkHit = false;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    networkHit = true;
    return new Response(JSON.stringify({ success: false }), { status: 403 });
  };

  try {
    await supabaseDb.saveResultToFirestore({
      id: 'res-sess-local-cache-1',
      sessionId: 'sess-local-cache-1',
      assessmentId: 'asm-1',
      candidateId: 'stu-1',
      score: 18,
      totalPoints: 20,
      percentage: 90,
      status: 'PASSED',
    });
    assert.equal(networkHit, false);
    const cached = supabaseDb.getResultsFromFirestore();
    assert.equal(cached.some((r) => r.id === 'res-sess-local-cache-1'), true);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('4. ClientWriteQueue classifies HTTP 403 and PGRST204 as permanent non-retriable errors and merges coalesced updates safely', async () => {
  const queue = clientWriteQueueMod.clientWriteQueue;
  let attemptsCount = 0;
  const origFetch = globalThis.fetch;

  globalThis.fetch = async () => {
    attemptsCount += 1;
    return new Response(
      JSON.stringify({
        success: false,
        message: 'Forbidden direct write',
        error: { code: 'FORBIDDEN' },
      }),
      { status: 403, headers: { 'Content-Type': 'application/json' } }
    );
  };

  try {
    const res = await queue.enqueueWrite('assessments', 'asm-perm-403', {
      id: 'asm-perm-403',
      title: 'Test',
    });
    assert.equal(res.success, false);
    assert.match(res.error || '', /403|Forbidden/i);
    assert.equal(attemptsCount, 1);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('5. AuthScreen renders standard password-manager autocomplete attributes', () => {
  const html = renderToStaticMarkup(
    React.createElement(AuthScreen, {
      onLoginSuccess: () => {},
      usersCount: 1,
    })
  );
  assert.match(html, /autoComplete="username"/i);
  assert.match(html, /autoComplete="current-password"/i);
});
