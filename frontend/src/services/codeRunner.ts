import { CodeExecutionResult, TestCase } from '../types';
import { getLocalStoredUser } from './firebase';
import { API_BASE } from './supabaseDatabase';

export type ComparisonMode = 'EXACT' | 'TRIM_WHITESPACE' | 'TOKEN_BASED';

export interface SingleExecutionResult {
  status:
    | 'Passed'
    | 'Wrong Answer'
    | 'Compilation Error'
    | 'Runtime Error'
    | 'Time Limit Exceeded'
    | 'Memory Limit Exceeded'
    | 'Compiler Unavailable';
  input: string;
  yourOutput: string;
  expectedOutput?: string;
  executionTimeMs: number;
  memoryUsageMb?: number;
  memoryKb?: number;
  compilationError?: string;
  error?: string;
}

const EXECUTION_FETCH_TIMEOUT_MS = 60000;

function codeExecutionAuthHeaders(): Headers {
  const headers = new Headers({ 'Content-Type': 'application/json' });
  if (typeof window !== 'undefined') {
    const token = localStorage.getItem('codeguard_auth_token');
    if (token) headers.set('Authorization', `Bearer ${token}`);
    const localUser = getLocalStoredUser();
    if (localUser?.id) {
      headers.set('x-user-id', localUser.id);
      if (localUser.role) headers.set('x-user-role', localUser.role);
    }
  }
  return headers;
}

export async function executeCustomInput(
  language: string,
  sourceCode: string,
  input: string,
  expectedOutput?: string,
  context?: { assessmentId?: string; sessionId?: string; questionId?: string }
): Promise<SingleExecutionResult> {
  const startedAt = Date.now();
  const controller = new AbortController();
  const abortTimer = setTimeout(() => controller.abort(), EXECUTION_FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(`${API_BASE}/api/code/run`, {
      method: 'POST',
      headers: codeExecutionAuthHeaders(),
      body: JSON.stringify({
        language,
        sourceCode,
        input,
        expectedOutput,
        ...(context?.assessmentId ? { assessmentId: context.assessmentId, testId: context.assessmentId } : {}),
        ...(context?.sessionId ? { sessionId: context.sessionId } : {}),
        ...(context?.questionId ? { questionId: context.questionId } : {}),
      }),
      signal: controller.signal,
    });
    const payload = await response.json().catch(() => null);
    const raw = payload?.data || payload;
    if (!response.ok) {
      const errorMsg =
        payload?.message ||
        payload?.error?.message ||
        raw?.message ||
        `Code execution request failed with HTTP ${response.status}.`;
      return {
        status: response.status === 503 ? 'Compiler Unavailable' : 'Runtime Error',
        input,
        yourOutput: '',
        expectedOutput,
        executionTimeMs: Date.now() - startedAt,
        memoryUsageMb: 0,
        error: errorMsg,
      };
    }
    return {
      status: raw.status || (raw.success ? 'Passed' : 'Runtime Error'),
      input: raw.input ?? input,
      yourOutput: raw.yourOutput ?? raw.stdout ?? '',
      expectedOutput: raw.expectedOutput ?? expectedOutput,
      executionTimeMs: raw.executionTimeMs ?? raw.executionTime ?? 0,
      memoryUsageMb: raw.memoryUsageMb ?? 0,
      memoryKb: raw.memoryKb ?? 0,
      compilationError: raw.compilationError || undefined,
      error: raw.error || raw.stderr || undefined,
    };
  } catch (error) {
    const isAbort = error instanceof Error && error.name === 'AbortError';
    return {
      status: isAbort ? 'Time Limit Exceeded' : 'Runtime Error',
      input,
      yourOutput: '',
      expectedOutput,
      executionTimeMs: Date.now() - startedAt,
      memoryUsageMb: 0,
      error: isAbort
        ? 'Execution request timed out while waiting for the server.'
        : error instanceof Error
        ? error.message
        : String(error),
    };
  } finally {
    clearTimeout(abortTimer);
  }
}

export async function executeCodeInSandbox(
  language: string,
  sourceCode: string,
  testCases: TestCase[],
  timeLimitMs: number = 5000,
  memoryLimitMb: number = 256,
  comparisonMode: ComparisonMode = 'TRIM_WHITESPACE',
  questionId?: string,
  context?: { assessmentId?: string; sessionId?: string }
): Promise<CodeExecutionResult> {
  const safeTestCases = Array.isArray(testCases) ? testCases : [];
  if (safeTestCases.length === 0 && !questionId) {
    return {
      status: 'Wrong Answer',
      stdout: '',
      stderr: 'No test cases are available for evaluation.',
      executionTimeMs: 0,
      memoryUsageMb: 0,
      testCasesPassed: 0,
      totalTestCases: 0,
      testCaseResults: [],
    };
  }

  const controller = new AbortController();
  const abortTimer = setTimeout(() => controller.abort(), EXECUTION_FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(`${API_BASE}/api/code/run`, {
      method: 'POST',
      headers: codeExecutionAuthHeaders(),
      body: JSON.stringify({
        language,
        sourceCode,
        ...(questionId ? { questionId } : {}),
        ...(context?.assessmentId ? { assessmentId: context.assessmentId, testId: context.assessmentId } : {}),
        ...(context?.sessionId ? { sessionId: context.sessionId } : {}),
        ...(safeTestCases.length > 0 ? { testCases: safeTestCases } : {}),
        timeLimitMs,
        memoryLimitMb,
        comparisonMode,
      }),
      signal: controller.signal,
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok) {
      const error =
        payload?.message ||
        payload?.error?.message ||
        `Code execution request failed with HTTP ${response.status}.`;
      return {
        status: response.status === 503 ? 'Compiler Unavailable' : 'Runtime Error',
        stdout: '',
        stderr: error,
        executionTimeMs: 0,
        memoryUsageMb: 0,
        testCasesPassed: 0,
        totalTestCases: safeTestCases.length,
        testCaseResults: [],
      };
    }
    const data = payload?.data || payload;
    if (!data || typeof data !== 'object' || !Array.isArray(data.testCaseResults)) {
      return {
        status: 'Runtime Error',
        stdout: '',
        stderr: 'The code execution service returned an invalid response.',
        executionTimeMs: 0,
        memoryUsageMb: 0,
        testCasesPassed: 0,
        totalTestCases: safeTestCases.length,
        testCaseResults: [],
      };
    }
    return data;
  } catch (error) {
    const isAbort = error instanceof Error && error.name === 'AbortError';
    return {
      status: isAbort ? 'Time Limit Exceeded' : 'Runtime Error',
      stdout: '',
      stderr: isAbort
        ? 'Execution request timed out while waiting for the server.'
        : error instanceof Error
        ? error.message
        : String(error),
      executionTimeMs: 0,
      memoryUsageMb: 0,
      testCasesPassed: 0,
      totalTestCases: safeTestCases.length,
      testCaseResults: [],
    };
  } finally {
    clearTimeout(abortTimer);
  }
}

export function compareOutputs(
  expected: string,
  actual: string,
  mode: ComparisonMode = 'TRIM_WHITESPACE'
): boolean {
  const expStr = expected === null || expected === undefined ? '' : String(expected);
  const actStr = actual === null || actual === undefined ? '' : String(actual);

  if (mode === 'EXACT') {
    return expStr === actStr;
  }

  if (mode === 'TOKEN_BASED') {
    const expTokens = expStr.trim().split(/\s+/).filter(Boolean);
    const actTokens = actStr.trim().split(/\s+/).filter(Boolean);
    if (expTokens.length !== actTokens.length) return false;
    return expTokens.every((tok, idx) => tok === actTokens[idx]);
  }

  const normalize = (value: string) => value
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .replace(/\n+$/g, '');

  return normalize(expStr) === normalize(actStr);
}
