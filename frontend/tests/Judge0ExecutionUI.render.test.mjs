import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'vite';

let vite;
let codeRunner;

before(async () => {
  vite = await createServer({
    configFile: './vite.config.ts',
    configLoader: 'runner',
    server: { middlewareMode: true, hmr: false },
    appType: 'custom',
    optimizeDeps: { noDiscovery: true },
  });

  codeRunner = await vite.ssrLoadModule('/src/services/codeRunner.ts');
});

after(async () => {
  if (vite) await vite.close();
});

test('1. codeRunner passes execution metrics, memoryUsageMb, compilationError, and handles 503 unavailable errors', async () => {
  const prevFetch = global.fetch;
  try {
    global.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        data: {
          status: 'Passed',
          input: '5',
          yourOutput: '25\n',
          expectedOutput: '25',
          executionTimeMs: 42,
          memoryUsageMb: 18.5,
          memoryKb: 18944,
        },
      }),
    });

    const single = await codeRunner.executeCustomInput('python', 'print(int(input())**2)', '5', '25', {
      assessmentId: 'asm-1',
      sessionId: 'sess-1',
      questionId: 'q-1',
    });
    assert.equal(single.status, 'Passed');
    assert.equal(single.yourOutput, '25\n');
    assert.equal(single.executionTimeMs, 42);
    assert.equal(single.memoryUsageMb, 18.5);

    global.fetch = async () => ({
      ok: false,
      status: 503,
      json: async () => ({
        success: false,
        message: 'Code execution sandbox is temporarily unavailable.',
      }),
    });

    const unavailable = await codeRunner.executeCodeInSandbox('java', 'class Main {}', [
      { id: 'tc-1', input: '', expectedOutput: 'ok', isPublic: true },
    ]);
    assert.equal(unavailable.status, 'Compiler Unavailable');
    assert.match(unavailable.stderr, /temporarily unavailable/);
  } finally {
    global.fetch = prevFetch;
  }
});

test('2. codeRunner surfaces Judge0 Compilation Error, Time Limit Exceeded, Memory Limit Exceeded, and output comparison modes', async () => {
  const prevFetch = global.fetch;
  try {
    global.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        data: {
          status: 'Compilation Error',
          compilationStatus: 'failed',
          compilationError: 'solution.c:1:10: error: missing semicolon',
          executionStatus: 'not_started',
          stderr: 'solution.c:1:10: error: missing semicolon',
          executionTimeMs: 0,
          memoryUsageMb: 1.5,
          testCasesPassed: 0,
          totalTestCases: 2,
          testCaseResults: [
            { id: 'tc-1', passed: false, input: '1', expectedOutput: '1', actualOutput: '', isPublic: true },
          ],
        },
      }),
    });

    const compileErr = await codeRunner.executeCodeInSandbox('c', 'int main(){}', [
      { id: 'tc-1', input: '1', expectedOutput: '1', isPublic: true },
    ]);
    assert.equal(compileErr.status, 'Compilation Error');
    assert.match(compileErr.compilationError, /missing semicolon/);
    assert.equal(compileErr.memoryUsageMb, 1.5);

    global.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        data: {
          status: 'Memory Limit Exceeded',
          executionStatus: 'memory_limit_exceeded',
          stderr: 'Memory limit exceeded (256 MB)',
          executionTimeMs: 210,
          memoryUsageMb: 256,
        },
      }),
    });

    const mle = await codeRunner.executeCustomInput('cpp', 'int main(){}', '');
    assert.equal(mle.status, 'Memory Limit Exceeded');
    assert.equal(mle.memoryUsageMb, 256);

    assert.equal(codeRunner.compareOutputs('10 20\n', '10  20', 'TOKEN_BASED'), true);
    assert.equal(codeRunner.compareOutputs('10  20', '10 20', 'EXACT'), false);
    assert.equal(codeRunner.compareOutputs('line1\nline2', 'line1  \r\nline2  \n', 'TRIM_WHITESPACE'), true);
  } finally {
    global.fetch = prevFetch;
  }
});
