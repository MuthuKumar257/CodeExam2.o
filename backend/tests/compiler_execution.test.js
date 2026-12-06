import test from 'node:test';
import assert from 'node:assert/strict';
import { executeCodeInSandbox, executeCodeBatchInSandbox, normalizeLanguage, LANGUAGE_CONFIG } from '../services/codeRunnerService.js';
import { detectJavaMainClass, resolveExecutable, testExecutable, auditToolchains } from '../services/compilerRegistry.js';
import { evaluateOutput, normalizeOutputLines, calculateQuestionScore, calculateTestCaseBasedScore } from '../services/scoringService.js';
import { SubmissionService } from '../services/submissionService.js';
import { SubmissionController } from '../controllers/submissionController.js';
import { memoryStore } from '../services/supabaseService.js';
import codeRoutes from '../routes/codeRoutes.js';
import submissionRoutes from '../routes/submissionRoutes.js';
import { authenticate } from '../middleware/authMiddleware.js';

test('Security: all code execution and submission routes require authentication', () => {
  for (const [router, path] of [
    [codeRoutes, '/run'],
    [codeRoutes, '/submit'],
    [submissionRoutes, '/run'],
  ]) {
    const routeLayer = router.stack.find((layer) => layer.route?.path === path);
    assert.ok(routeLayer, `Expected route ${path} to be registered`);
    assert.ok(routeLayer.route.stack.some((handler) => handler.handle === authenticate), `${path} must authenticate`);
  }
});

test('Compiler Registry: detectJavaMainClass extracts class name correctly', () => {
  const code1 = `
    package com.example;
    public class Solution {
      public static void main(String[] args) {
        System.out.println("Hello");
      }
    }
  `;
  assert.equal(detectJavaMainClass(code1), 'Solution');

  const code2 = `
    class TwoSum {
      public static void main(String[] args) {
      }
    }
  `;
  assert.equal(detectJavaMainClass(code2), 'TwoSum');

  const code3 = `
    public final class Calculator {
      public static void main(String[] args) {}
    }
  `;
  assert.equal(detectJavaMainClass(code3), 'Calculator');

  // Fallback default
  assert.equal(detectJavaMainClass('// no code or class here'), 'Main');
});

test('Compiler Registry: normalizeLanguage maps aliases correctly', () => {
  assert.equal(normalizeLanguage('C++'), 'cpp');
  assert.equal(normalizeLanguage('golang'), 'go');
  assert.equal(normalizeLanguage('py'), 'python');
  assert.equal(normalizeLanguage('js'), 'javascript');
  assert.equal(normalizeLanguage('ts'), 'typescript');
  assert.equal(normalizeLanguage('rs'), 'rust');
  assert.equal(normalizeLanguage('JAVA'), 'java');
});

test('Compiler Registry: auditToolchains returns status for all 10 languages', async () => {
  const report = await auditToolchains();
  assert.ok(report);
  assert.ok(report.javascript);
  assert.equal(report.javascript.readyLocally, true);
  assert.ok(report.python);
  assert.ok(report.java);
  assert.ok(report.cpp);
  assert.ok(report.c);
  assert.ok(report.go);
  assert.ok(report.rust);
});

test('Execution: JavaScript executes stdout correctly', async () => {
  const result = await executeCodeInSandbox('javascript', 'console.log("Hello from JS test");', '', 5000);
  assert.equal(result.status, 'passed');
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout.trim(), 'Hello from JS test');
});

test('Execution: JavaScript handles input via stdin', async () => {
  const code = `
    const fs = require('fs');
    const input = fs.readFileSync(0, 'utf-8').trim();
    console.log('Echo: ' + input);
  `;
  const result = await executeCodeInSandbox('javascript', code, 'CodeExam2026', 5000);
  assert.equal(result.status, 'passed');
  assert.equal(result.stdout.trim(), 'Echo: CodeExam2026');
});

test('Execution: Preserves leading output whitespace for evaluation', async () => {
  const result = await executeCodeInSandbox('javascript', 'process.stdout.write("  output \\n");', '', 5000);
  assert.equal(result.stdout, '  output \n');
});

test('Execution: Syntax error produces runtime error with stderr, not failure', async () => {
  const invalidCode = `function invalid( { `;
  const result = await executeCodeInSandbox('javascript', invalidCode, '', 5000);
  assert.equal(result.status, 'runtime_error');
  assert.notEqual(result.exitCode, 0);
  assert.ok(result.stderr.length > 0);
});

test('Execution: Infinite loop triggers time limit exceeded', async () => {
  const loopCode = `while(true) {}`;
  const result = await executeCodeInSandbox('javascript', loopCode, '', 1000);
  assert.equal(result.status, 'time_limit_exceeded');
  assert.equal(result.success, false);
});

test('Execution: Production refuses to run code locally without a configured sandbox', async () => {
  const previousNodeEnv = process.env.NODE_ENV;
  const previousJudge0Url = process.env.JUDGE0_URL;
  process.env.NODE_ENV = 'production';
  delete process.env.JUDGE0_URL;

  try {
    const result = await executeCodeBatchInSandbox('javascript', 'console.log("unsafe");', [{ input: '' }]);
    assert.equal(result.results[0].status, 'compiler_unavailable');
    assert.match(result.toolchainError, /JUDGE0_URL/);
  } finally {
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
    if (previousJudge0Url === undefined) delete process.env.JUDGE0_URL;
    else process.env.JUDGE0_URL = previousJudge0Url;
  }
});

test('Execution: Production runs through the configured sandbox', async () => {
  const previousNodeEnv = process.env.NODE_ENV;
  const previousJudge0Url = process.env.JUDGE0_URL;
  const previousFetch = global.fetch;
  process.env.NODE_ENV = 'production';
  process.env.JUDGE0_URL = 'https://judge0.internal';
  global.fetch = async () => ({
    ok: true,
    json: async () => ({ status: { id: 3 }, stdout: 'sandboxed\n', time: '0.01' }),
  });

  try {
    const result = await executeCodeBatchInSandbox('javascript', 'console.log("sandboxed");', [{ input: '' }]);
    assert.equal(result.results[0].status, 'passed');
    assert.equal(result.results[0].stdout, 'sandboxed\n');
    assert.equal(result.metrics.executionEngine, 'judge0_sandbox');
  } finally {
    global.fetch = previousFetch;
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
    if (previousJudge0Url === undefined) delete process.env.JUDGE0_URL;
    else process.env.JUDGE0_URL = previousJudge0Url;
  }
});

test('Execution: Language config contains all supported languages', async () => {
  const config = LANGUAGE_CONFIG['csharp'];
  assert.ok(config);
  assert.ok(LANGUAGE_CONFIG['java']);
  assert.ok(LANGUAGE_CONFIG['python']);
  assert.ok(LANGUAGE_CONFIG['cpp']);
  assert.ok(LANGUAGE_CONFIG['c']);
  assert.ok(LANGUAGE_CONFIG['go']);
  assert.ok(LANGUAGE_CONFIG['rust']);
  assert.ok(LANGUAGE_CONFIG['kotlin']);
});

test('Output Evaluation: Handles trailing newline differences safely', () => {
  assert.equal(evaluateOutput('Hello World\n', 'Hello World'), true);
  assert.equal(evaluateOutput('Hello World\n\n\n', 'Hello World'), true);
  assert.equal(evaluateOutput('Line 1  \nLine 2  \n', 'Line 1\nLine 2'), true);
});

test('Output Evaluation: Handles Windows vs Unix line endings safely', () => {
  assert.equal(evaluateOutput('Line 1\r\nLine 2\r\n', 'Line 1\nLine 2\n'), true);
  assert.equal(evaluateOutput('Line 1\r\nLine 2', 'Line 1\nLine 2'), true);
});

test('Output Evaluation: Preserves meaningful internal characters and rejects incorrect output', () => {
  assert.equal(evaluateOutput('Hello World', 'Hello world'), false); // Case sensitive
  assert.equal(evaluateOutput('12 34', '12  34'), false); // Internal spacing
  assert.equal(evaluateOutput(' 12', '12'), false); // Leading whitespace is meaningful
  assert.equal(evaluateOutput('12  \n', '12'), true); // Trailing whitespace is ignored
  assert.equal(evaluateOutput('Wrong', 'Expected'), false);
});

test('Output Evaluation: Honors explicitly configured comparison modes', () => {
  assert.equal(evaluateOutput('12  34', '12 34', 'TOKEN_BASED'), true);
  assert.equal(evaluateOutput('12  34', '12 34', 'EXACT'), false);
});

test('Output Evaluation: Handles empty input and empty output correctly', () => {
  assert.equal(evaluateOutput('', ''), true);
  assert.equal(evaluateOutput('\n\r\n', ''), true);
  assert.equal(evaluateOutput('', 'some expected'), false);
  assert.equal(evaluateOutput('some actual', ''), false);
});

test('Submission Workflow: Evaluates and grades question submission end-to-end', async () => {
  const testQuestionId = `test-q-${Date.now()}`;
  memoryStore.questions.push({
    id: testQuestionId,
    title: 'Sum Problem',
    marks: 20,
    testcases: [
      { id: 'tc-1', question_id: testQuestionId, input: '2 3', expected_output: '5', is_hidden: false },
      { id: 'tc-2', question_id: testQuestionId, input: '10 20', expected_output: '30', is_hidden: true },
    ],
  });

  const correctCode = `
    const fs = require('fs');
    const input = fs.readFileSync(0, 'utf-8').trim();
    if (!input) process.exit(0);
    const [a, b] = input.split(/\\s+/).map(Number);
    console.log(a + b);
  `;

  const subResult = await SubmissionService.submitQuestionCode({
    studentId: 'test-student-1',
    studentName: 'Alice',
    testId: 'test-asm-1',
    questionId: testQuestionId,
    code: correctCode,
    language: 'javascript',
  });

  assert.equal(subResult.resultStatus, 'ACCEPTED');
  assert.equal(subResult.passed_count, 2);
  assert.equal(subResult.total_testcases, 2);
  assert.equal(subResult.score, 20);
  assert.equal(subResult.testcase_results.length, 2);
  assert.equal(subResult.testcase_results[0].passed, true);
  assert.equal(subResult.testcase_results[1].passed, true);
});

test('Submission Workflow: Handles partial failures and awards marks only for passed hidden test cases', async () => {
  const testQuestionId = `test-q-partial-${Date.now()}`;
  memoryStore.questions.push({
    id: testQuestionId,
    title: 'Condition Problem',
    marks: 20,
    testcases: [
      { id: 'tc-pub', question_id: testQuestionId, input: '1', expected_output: '1', is_hidden: false },
      { id: 'tc-hid-1', question_id: testQuestionId, input: '1', expected_output: '1', is_hidden: true },
      { id: 'tc-hid-2', question_id: testQuestionId, input: '2', expected_output: '4', is_hidden: true },
    ],
  });

  // Code that outputs 1 (passes public + 1 hidden, fails 2nd hidden)
  const partialCode = `
    const fs = require('fs');
    const input = fs.readFileSync(0, 'utf-8').trim();
    console.log(1);
  `;

  const subResult = await SubmissionService.submitQuestionCode({
    studentId: 'test-student-2',
    studentName: 'Bob',
    testId: 'test-asm-1',
    questionId: testQuestionId,
    code: partialCode,
    language: 'javascript',
  });

  assert.equal(subResult.resultStatus, 'PARTIAL');
  assert.equal(subResult.passed_count, 2);
  assert.equal(subResult.total_testcases, 3);
  assert.equal(subResult.hidden_passed_count, 1);
  assert.equal(subResult.hidden_total_count, 2);
  assert.equal(subResult.score, 10); // 1 of 2 hidden passed on 20 marks => 10 marks
  assert.equal(subResult.testcase_results[0].passed, true);
  assert.equal(subResult.testcase_results[0].max_marks, 0); // Public carries 0 marks
  assert.equal(subResult.testcase_results[1].passed, true);
  assert.equal(subResult.testcase_results[1].marks_awarded, 10);
  assert.equal(subResult.testcase_results[2].passed, false);
  assert.equal(subResult.testcase_results[2].marks_awarded, 0);
});

test('Submission Workflow: Re-evaluates changed code even when the submission ID is reused', async () => {
  const testQuestionId = `test-q-resubmission-${Date.now()}`;
  memoryStore.questions.push({
    id: testQuestionId,
    title: 'Resubmission Problem',
    marks: 10,
    testCases: [{ id: 'tc-1', input: '', expectedOutput: 'correct', isPublic: true }],
  });
  const submissionId = `sub-resubmit-${Date.now()}`;

  const first = await SubmissionService.submitQuestionCode({
    studentId: 'test-student-resubmit',
    testId: 'test-asm-resubmit',
    questionId: testQuestionId,
    code: 'console.log("wrong");',
    language: 'javascript',
    submissionId,
  });
  const second = await SubmissionService.submitQuestionCode({
    studentId: 'test-student-resubmit',
    testId: 'test-asm-resubmit',
    questionId: testQuestionId,
    code: 'console.log("correct");',
    language: 'javascript',
    submissionId,
  });

  assert.equal(first.resultStatus, 'WRONG_ANSWER');
  assert.equal(second.resultStatus, 'ACCEPTED');
  assert.equal(second.testcase_results[0].actual_output, 'correct\n');
});

test('Submission Workflow: Runtime errors do not receive marks', async () => {
  const testQuestionId = `test-q-runtime-score-${Date.now()}`;
  memoryStore.questions.push({
    id: testQuestionId,
    title: 'Runtime Failure Problem',
    marks: 10,
    testCases: [
      { id: 'tc-ok', input: 'ok', expectedOutput: 'ok', isPublic: true },
      { id: 'tc-error', input: 'error', expectedOutput: 'ok', isPublic: true },
    ],
  });
  const result = await SubmissionService.submitQuestionCode({
    studentId: 'test-student-runtime',
    testId: 'test-asm-runtime',
    questionId: testQuestionId,
    code: `
      const input = require('fs').readFileSync(0, 'utf8').trim();
      if (input === 'error') process.exit(1);
      console.log(input);
    `,
    language: 'javascript',
    submissionId: `sub-runtime-${Date.now()}`,
  });

  assert.equal(result.resultStatus, 'RUNTIME_ERROR');
  assert.equal(result.passed_count, 1);
  assert.equal(result.score, 0);
  assert.equal(result.testcase_results[0].marks_awarded, 0);
});

test('Execute and Submit APIs: Agree on verdict and expose final submission results', async () => {
  const testQuestionId = `test-q-api-response-${Date.now()}`;
  memoryStore.questions.push({
    id: testQuestionId,
    title: 'API Response Problem',
    marks: 10,
    testCases: [{ id: 'tc-1', input: '', expectedOutput: 'ok', isPublic: true }],
  });
  const response = {
    statusCode: 200,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.payload = payload;
      return this;
    },
  };
  const runResponse = {
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.payload = payload;
      return this;
    },
  };
  const sourceCode = 'console.log("ok");';
  const testCases = memoryStore.questions.find((question) => question.id === testQuestionId).testCases;

  await SubmissionController.runCode({
    body: { language: 'javascript', sourceCode, testCases },
  }, runResponse, (error) => {
    throw error;
  });

  await SubmissionController.submitCode({
    body: {
      testId: 'test-asm-api',
      questionId: testQuestionId,
      studentId: 'test-student-api',
      code: sourceCode,
      language: 'javascript',
      submissionId: `sub-api-${Date.now()}`,
    },
    user: null,
  }, response, (error) => {
    throw error;
  });

  const execResult = response.payload.data.execResult;
  assert.equal(response.statusCode, 201);
  assert.equal(execResult.status, 'Accepted');
  assert.equal(execResult.testCasesPassed, 1);
  assert.equal(execResult.totalTestCases, 1);
  assert.equal(execResult.score, 10);
  assert.equal(execResult.testCaseResults[0].actualOutput, 'ok\n');
  assert.equal(execResult.status, runResponse.payload.data.status);
  assert.equal(execResult.testCasesPassed, runResponse.payload.data.testCasesPassed);
  assert.equal(execResult.totalTestCases, runResponse.payload.data.totalTestCases);
  assert.equal(execResult.testCaseResults[0].passed, runResponse.payload.data.testCaseResults[0].passed);
});

test('Execute API: Returns the same normalized status and raw output contract for custom input', async () => {
  const response = {
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.payload = payload;
      return this;
    },
  };
  await SubmissionController.runCode({
    body: {
      language: 'javascript',
      sourceCode: 'process.stdout.write("  output \\r\\n");',
      input: '',
      expectedOutput: '  output',
    },
  }, response, (error) => {
    throw error;
  });

  assert.equal(response.payload.data.status, 'Passed');
  assert.equal(response.payload.data.yourOutput, '  output \r\n');
});

const javaCompiler = await resolveExecutable('javac', 'JAVA_COMPILER');
const javaAvailable = (await testExecutable(javaCompiler, ['-version'])).available;
const pythonCommand = process.platform === 'win32' ? 'python' : 'python3';
const pythonRuntime = await resolveExecutable(pythonCommand, 'PYTHON_RUNTIME');
const pythonAvailable = (await testExecutable(pythonRuntime, ['--version'])).available;

test('Submission Workflow: Java compiles, reads stdin and preserves meaningful output spacing', { skip: !javaAvailable }, async () => {
  const testQuestionId = `test-q-java-${Date.now()}`;
  memoryStore.questions.push({
    id: testQuestionId,
    title: 'Java Input Problem',
    marks: 10,
    testCases: [{ id: 'tc-java', input: 'hello\n', expectedOutput: '  hello', isPublic: true }],
  });
  const result = await SubmissionService.submitQuestionCode({
    studentId: 'test-student-java',
    testId: 'test-asm-java',
    questionId: testQuestionId,
    code: `
      import java.io.*;
      public class Main {
        public static void main(String[] args) throws Exception {
          BufferedReader reader = new BufferedReader(new InputStreamReader(System.in));
          System.out.println("  " + reader.readLine());
        }
      }
    `,
    language: 'java',
    submissionId: `sub-java-${Date.now()}`,
  });

  assert.equal(result.resultStatus, 'ACCEPTED');
  assert.equal(normalizeOutputLines(result.testcase_results[0].actual_output), '  hello');
});

test('Submission Workflow: Java compilation failures are reported and receive no marks', { skip: !javaAvailable }, async () => {
  const testQuestionId = `test-q-java-error-${Date.now()}`;
  memoryStore.questions.push({
    id: testQuestionId,
    title: 'Java Compilation Failure',
    marks: 10,
    testCases: [{ id: 'tc-java-error', input: '', expectedOutput: '', isPublic: true }],
  });
  const result = await SubmissionService.submitQuestionCode({
    studentId: 'test-student-java-error',
    testId: 'test-asm-java-error',
    questionId: testQuestionId,
    code: 'public class Main { public static void main(String[] args) { broken } }',
    language: 'java',
    submissionId: `sub-java-error-${Date.now()}`,
  });

  assert.equal(result.resultStatus, 'COMPILATION_ERROR');
  assert.equal(result.compilationStatus, 'failed');
  assert.equal(result.score, 0);
  assert.ok(result.compilationError);
});

test('Submission Workflow: Python reads stdin and passes an empty-output case', { skip: !pythonAvailable }, async () => {
  const testQuestionId = `test-q-python-${Date.now()}`;
  memoryStore.questions.push({
    id: testQuestionId,
    title: 'Python Input Problem',
    marks: 10,
    testCases: [
      { id: 'tc-python-input', input: 'alpha\n', expectedOutput: '  alpha', isPublic: true },
      { id: 'tc-python-empty', input: '', expectedOutput: '', isPublic: true },
    ],
  });
  const result = await SubmissionService.submitQuestionCode({
    studentId: 'test-student-python',
    testId: 'test-asm-python',
    questionId: testQuestionId,
    code: `
import sys
value = sys.stdin.read().strip()
if value:
    print("  " + value)
`,
    language: 'python',
    submissionId: `sub-python-${Date.now()}`,
  });

  assert.equal(result.resultStatus, 'ACCEPTED');
  assert.equal(result.passed_count, 2);
  assert.equal(normalizeOutputLines(result.testcase_results[0].actual_output), '  alpha');
  assert.equal(result.testcase_results[1].actual_output, '');
});

test('Toolchain Discovery: resolves Java JDK even when PATH and JAVA_HOME are stripped', { skip: !javaAvailable }, async () => {
  const previousPath = process.env.PATH;
  const previousJavaHome = process.env.JAVA_HOME;

  process.env.PATH = (previousPath || '')
    .split(process.platform === 'win32' ? ';' : ':')
    .filter((entry) => !/java|jdk|jre|adoptium|zulu|corretto/i.test(entry))
    .join(process.platform === 'win32' ? ';' : ':');
  delete process.env.JAVA_HOME;

  try {
    const resolvedJavac = await resolveExecutable('javac', 'JAVA_COMPILER_MISSING_OVERRIDE');
    const compProbe = await testExecutable(resolvedJavac, ['-version']);
    assert.equal(compProbe.available, true, `Expected javac to be discovered without PATH/JAVA_HOME, got: ${resolvedJavac}`);

    const batch = await executeCodeBatchInSandbox(
      'java',
      'public class Main { public static void main(String[] args) { System.out.println("ok"); } }',
      [{ input: '' }]
    );
    assert.equal(batch.results[0].status, 'passed');
    assert.equal(batch.results[0].stdout.trim(), 'ok');
  } finally {
    process.env.PATH = previousPath;
    if (previousJavaHome === undefined) delete process.env.JAVA_HOME;
    else process.env.JAVA_HOME = previousJavaHome;
  }
});
