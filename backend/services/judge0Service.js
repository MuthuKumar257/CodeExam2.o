import { LANGUAGE_REGISTRY, detectJavaMainClass, normalizeLanguage } from './compilerRegistry.js';
import { logger } from '../utils/logger.js';

const DEFAULT_TIMEOUT_SEC = 30;
const DEFAULT_POLL_INTERVAL_MS = 1000;
const DEFAULT_MAX_POLL_ATTEMPTS = 30;
const DEFAULT_CONCURRENCY = 5;
const LANGUAGE_CACHE_TTL_MS = 5 * 60 * 1000;

const languageCache = {
  baseUrl: '',
  fetchedAt: 0,
  languages: null,
  resolvedByCodeExamId: new Map(),
};

function encodeBase64(text) {
  return Buffer.from(String(text ?? ''), 'utf8').toString('base64');
}

function decodeBase64(value) {
  if (value === null || value === undefined) return '';
  const raw = String(value);
  if (!raw) return '';
  try {
    const normalized = raw.replace(/\s+/g, '');
    // Verify string looks like valid base64 when decoding Judge0 base64 responses
    const decoded = Buffer.from(normalized, 'base64');
    if (decoded.length === 0 && normalized.length > 0) return raw;
    return decoded.toString('utf8');
  } catch {
    return raw;
  }
}

export function getJudge0Config() {
  const rawUrl = String(process.env.JUDGE0_URL || '').trim();
  const token = String(process.env.JUDGE0_TOKEN || process.env.JUDGE0_AUTH_TOKEN || '').trim();
  const authUser = String(process.env.JUDGE0_AUTH_USER || '').trim();
  const timeoutSecRaw = Number(process.env.JUDGE0_TIMEOUT ?? DEFAULT_TIMEOUT_SEC);
  const timeoutSec = Number.isFinite(timeoutSecRaw) && timeoutSecRaw > 0 ? Math.min(timeoutSecRaw, 180) : DEFAULT_TIMEOUT_SEC;
  const timeoutMs = Math.round(timeoutSec * 1000);

  const pollIntervalRaw = Number(process.env.JUDGE0_POLL_INTERVAL ?? DEFAULT_POLL_INTERVAL_MS);
  const pollIntervalMs = Number.isFinite(pollIntervalRaw) && pollIntervalRaw >= 50
    ? Math.min(pollIntervalRaw, 10000)
    : DEFAULT_POLL_INTERVAL_MS;

  const maxPollRaw = Number(process.env.JUDGE0_MAX_POLL_ATTEMPTS ?? DEFAULT_MAX_POLL_ATTEMPTS);
  const maxPollAttempts = Number.isFinite(maxPollRaw) && maxPollRaw >= 1
    ? Math.min(Math.floor(maxPollRaw), 120)
    : DEFAULT_MAX_POLL_ATTEMPTS;

  const concurrencyRaw = Number(process.env.JUDGE0_CONCURRENCY ?? DEFAULT_CONCURRENCY);
  const concurrency = Number.isFinite(concurrencyRaw) && concurrencyRaw >= 1
    ? Math.min(Math.floor(concurrencyRaw), 10)
    : DEFAULT_CONCURRENCY;

  let normalizedUrl = '';
  if (rawUrl) {
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch {
      const err = new Error('JUDGE0_URL must be a valid HTTP or HTTPS URL.');
      err.statusCode = 503;
      err.errorCode = 'INVALID_SANDBOX_CONFIG';
      throw err;
    }
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      const err = new Error('JUDGE0_URL must use HTTP or HTTPS.');
      err.statusCode = 503;
      err.errorCode = 'INVALID_SANDBOX_CONFIG';
      throw err;
    }
    normalizedUrl = parsed.toString().replace(/\/+$/, '');
  }

  return {
    configured: Boolean(normalizedUrl),
    baseUrl: normalizedUrl,
    token,
    authUser,
    timeoutSec,
    timeoutMs,
    pollIntervalMs,
    maxPollAttempts,
    concurrency,
  };
}

export function isJudge0Configured() {
  return Boolean(String(process.env.JUDGE0_URL || '').trim());
}

export function clearJudge0LanguageCache() {
  languageCache.baseUrl = '';
  languageCache.fetchedAt = 0;
  languageCache.languages = null;
  languageCache.resolvedByCodeExamId.clear();
}

function buildAuthHeaders(config, includeJsonContentType = false) {
  const headers = {};
  if (includeJsonContentType) {
    headers['Content-Type'] = 'application/json';
  }
  if (config.token) {
    headers['X-Auth-Token'] = config.token;
  }
  if (config.authUser) {
    headers['X-Auth-User'] = config.authUser;
  }
  return headers;
}

async function fetchWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...options,
      redirect: 'error',
      signal: controller.signal,
    });
  } catch (err) {
    if (err?.name === 'AbortError') {
      const timeoutErr = new Error('Judge0 request timed out.');
      timeoutErr.code = 'JUDGE0_TIMEOUT';
      throw timeoutErr;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

const LANGUAGE_MATCHERS = {
  c: {
    match: (name) => /^c\s*\(/i.test(name) || /^c$/i.test(name.trim()),
    score: (name) => (/gcc/i.test(name) ? 100 : /clang/i.test(name) ? 40 : 60),
  },
  cpp: {
    match: (name) => /^c\+\+\s*\(/i.test(name) || /^c\+\+$/i.test(name.trim()),
    score: (name) => (/gcc/i.test(name) ? 100 : /clang/i.test(name) ? 40 : 60),
  },
  java: {
    match: (name) => /^java\s*\(/i.test(name) || /^java$/i.test(name.trim()),
    score: (name) => (/openjdk|jdk/i.test(name) ? 100 : 70),
  },
  python: {
    match: (name) => /^python\s*\(/i.test(name) || /^python\s*3/i.test(name),
    score: (name) => (/python\s*(?:\()?3/i.test(name) && !/ml/i.test(name) ? 100 : /python\s*\(3/i.test(name) ? 90 : 20),
  },
  javascript: {
    match: (name) => /^javascript\s*\(/i.test(name) || /^node\.?js/i.test(name),
    score: (name) => (/node/i.test(name) ? 100 : 70),
  },
  typescript: {
    match: (name) => /^typescript\s*\(/i.test(name) || /^typescript$/i.test(name.trim()),
    score: () => 100,
  },
  go: {
    match: (name) => /^go\s*\(/i.test(name) || /^go$/i.test(name.trim()),
    score: () => 100,
  },
  rust: {
    match: (name) => /^rust\s*\(/i.test(name) || /^rust$/i.test(name.trim()),
    score: () => 100,
  },
  csharp: {
    match: (name) => /^c#\s*\(/i.test(name) || /^c#$/i.test(name.trim()),
    score: (name) => (/net/i.test(name) ? 100 : /mono/i.test(name) ? 80 : 60),
  },
  kotlin: {
    match: (name) => /^kotlin\s*\(/i.test(name) || /^kotlin$/i.test(name.trim()),
    score: () => 100,
  },
};

function extractVersionWeight(name) {
  const nums = String(name || '').match(/\d+/g);
  if (!nums || nums.length === 0) return 0;
  const major = Number(nums[0] || 0);
  const minor = Number(nums[1] || 0);
  return major * 100 + minor;
}

export function selectBestJudge0Language(languageId, judge0Languages = []) {
  const normalized = normalizeLanguage(languageId);
  const matcher = LANGUAGE_MATCHERS[normalized];
  if (!matcher || !Array.isArray(judge0Languages) || judge0Languages.length === 0) {
    return null;
  }

  const candidates = judge0Languages.filter((entry) => {
    if (!entry || typeof entry !== 'object') return false;
    if (entry.is_archived === true) return false;
    const idNum = Number(entry.id);
    if (!Number.isFinite(idNum) || idNum <= 0) return false;
    return matcher.match(String(entry.name || ''));
  });

  if (candidates.length === 0) return null;

  candidates.sort((a, b) => {
    const scoreDiff = matcher.score(b.name || '') - matcher.score(a.name || '');
    if (scoreDiff !== 0) return scoreDiff;
    const versionDiff = extractVersionWeight(b.name || '') - extractVersionWeight(a.name || '');
    if (versionDiff !== 0) return versionDiff;
    return Number(b.id) - Number(a.id);
  });

  return {
    id: Number(candidates[0].id),
    name: String(candidates[0].name || ''),
  };
}

export async function fetchJudge0Languages({ forceRefresh = false } = {}) {
  const config = getJudge0Config();
  if (!config.configured) {
    throw new Error('Code execution requires a configured private Judge0 sandbox (JUDGE0_URL).');
  }

  const now = Date.now();
  if (
    !forceRefresh &&
    languageCache.languages &&
    languageCache.baseUrl === config.baseUrl &&
    now - languageCache.fetchedAt < LANGUAGE_CACHE_TTL_MS
  ) {
    return languageCache.languages;
  }

  const languagesUrl = `${config.baseUrl}/languages`;
  const response = await fetchWithTimeout(
    languagesUrl,
    {
      method: 'GET',
      headers: buildAuthHeaders(config, false),
    },
    config.timeoutMs
  );

  if (response.status === 401 || response.status === 403) {
    const err = new Error('Judge0 authentication failed.');
    err.statusCode = 503;
    err.errorCode = 'JUDGE0_AUTH_FAILED';
    throw err;
  }

  if (!response.ok) {
    const err = new Error(`Judge0 /languages responded with HTTP ${response.status}`);
    err.statusCode = 503;
    err.errorCode = 'JUDGE0_UNAVAILABLE';
    throw err;
  }

  const data = await response.json();
  if (!Array.isArray(data)) {
    return null;
  }

  languageCache.baseUrl = config.baseUrl;
  languageCache.fetchedAt = now;
  languageCache.languages = data;
  languageCache.resolvedByCodeExamId.clear();

  for (const langId of Object.keys(LANGUAGE_REGISTRY)) {
    const matched = selectBestJudge0Language(langId, data);
    if (matched) {
      languageCache.resolvedByCodeExamId.set(langId, matched);
    }
  }

  return data;
}

export async function resolveJudge0Language(spec) {
  const envOverrideKey = `JUDGE0_LANG_ID_${String(spec.id || '').toUpperCase()}`;
  const envOverride = Number(process.env[envOverrideKey]);
  if (Number.isFinite(envOverride) && envOverride > 0) {
    return {
      id: envOverride,
      name: spec.name,
      source: 'env_override',
    };
  }

  const config = getJudge0Config();
  if (!config.configured) {
    return {
      id: spec.judge0Id || null,
      name: spec.name,
      source: 'registry_default',
    };
  }

  try {
    const catalog = await fetchJudge0Languages();
    if (Array.isArray(catalog)) {
      const resolved = languageCache.resolvedByCodeExamId.get(spec.id) || selectBestJudge0Language(spec.id, catalog);
      if (resolved) {
        languageCache.resolvedByCodeExamId.set(spec.id, resolved);
        return {
          id: resolved.id,
          name: resolved.name,
          source: 'judge0_languages_api',
        };
      }
      const err = new Error(`Language "${spec.name}" is not available on the Judge0 server.`);
      err.statusCode = 400;
      err.errorCode = 'LANGUAGE_UNAVAILABLE_ON_SANDBOX';
      throw err;
    }
  } catch (err) {
    if (err.errorCode === 'JUDGE0_AUTH_FAILED' || err.errorCode === 'LANGUAGE_UNAVAILABLE_ON_SANDBOX') {
      throw err;
    }
    if (process.env.NODE_ENV !== 'test') {
      logger.warn(`[Judge0] Failed to query /languages dynamically for ${spec.id}: ${err.message}`);
      throw err;
    }
    logger.warn(`[Judge0] Falling back to static mapping for ${spec.id} in test mode: ${err.message}`);
  }

  if (spec.judge0Id) {
    return {
      id: spec.judge0Id,
      name: spec.name,
      source: 'registry_default',
    };
  }

  const err = new Error(`Cloud sandbox has no language mapping for ${spec.id}`);
  err.statusCode = 400;
  err.errorCode = 'UNSUPPORTED_LANGUAGE';
  throw err;
}

export function prepareSourceForJudge0(spec, code) {
  let source = String(code ?? '').replace(/\0/g, '');
  if (spec.id === 'java') {
    // Judge0 compiles single-file Java as Main.java, so package declarations fail unless removed.
    source = source.replace(/^\s*package\s+[A-Za-z0-9_.]+\s*;\s*/gm, '');
    const mainClass = detectJavaMainClass(source);
    if (mainClass && mainClass !== 'Main') {
      const publicClassPattern = new RegExp(`public\\s+((?:final\\s+|abstract\\s+)*)class\\s+${mainClass}\\b`);
      if (publicClassPattern.test(source)) {
        source = source.replace(publicClassPattern, 'public $1class Main');
      } else {
        const plainClassPattern = new RegExp(`\\bclass\\s+${mainClass}\\b`);
        source = source.replace(plainClassPattern, 'public class Main');
      }
      // Rewrite self-instantiation/static helper calls to Main if needed
      source = source.replace(new RegExp(`\\b${mainClass}\\b`, 'g'), 'Main');
    }
  }
  return source;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readJudge0TextField(data, field, isBase64) {
  const raw = data?.[field];
  if (raw === null || raw === undefined) return '';
  const str = String(raw);
  if (!isBase64) return str;
  // Detect plain non-base64 test mocks cleanly (spaces/newlines not present in standard base64 text when short mock returns literal)
  if (/[^A-Za-z0-9+/=\s]/.test(str)) {
    return str;
  }
  return decodeBase64(str);
}

export function mapJudge0SubmissionResult(data, { useBase64 = true, memoryLimitMb = 256 } = {}) {
  const statusId = Number(data?.status?.id ?? data?.status_id ?? 0);
  const statusDesc = String(data?.status?.description || '');
  const stdout = readJudge0TextField(data, 'stdout', useBase64);
  const stderr = readJudge0TextField(data, 'stderr', useBase64);
  const compileOutput = readJudge0TextField(data, 'compile_output', useBase64);
  const message = readJudge0TextField(data, 'message', useBase64);

  const executionTimeMs = data?.time !== null && data?.time !== undefined && data?.time !== ''
    ? Math.max(0, Math.round(parseFloat(data.time) * 1000))
    : 0;
  const memoryKb = data?.memory !== null && data?.memory !== undefined && data?.memory !== ''
    ? Math.max(0, Math.round(Number(data.memory)))
    : 0;
  const memoryUsageMb = Math.round(((memoryKb / 1024) + Number.EPSILON) * 100) / 100;

  if (statusId === 6 || (compileOutput && statusId !== 3 && statusId !== 4)) {
    return {
      success: false,
      status: 'compilation_error',
      stdout: '',
      stderr: compileOutput || stderr || message || 'Compilation Error',
      executionTime: executionTimeMs,
      memoryKb,
      memoryUsageMb,
      judge0StatusId: statusId || 6,
      judge0StatusDescription: statusDesc || 'Compilation Error',
    };
  }

  if (statusId === 5) {
    return {
      success: false,
      status: 'time_limit_exceeded',
      stdout,
      stderr: stderr || message || 'Time Limit Exceeded: Execution exceeded time limit.',
      executionTime: executionTimeMs,
      memoryKb,
      memoryUsageMb,
      judge0StatusId: 5,
      judge0StatusDescription: statusDesc || 'Time Limit Exceeded',
    };
  }

  if (statusId === 8) {
    return {
      success: false,
      status: 'output_limit_exceeded',
      stdout,
      stderr: stderr || message || 'Output Limit Exceeded: Program produced too much output.',
      executionTime: executionTimeMs,
      memoryKb,
      memoryUsageMb,
      judge0StatusId: 8,
      judge0StatusDescription: statusDesc || 'Runtime Error (SIGXFSZ)',
    };
  }

  if (statusId === 13) {
    return {
      success: false,
      status: 'compiler_unavailable',
      stdout: '',
      stderr: 'Execution sandbox encountered an internal error. Please try again.',
      executionTime: executionTimeMs,
      memoryKb,
      memoryUsageMb,
      judge0StatusId: 13,
      judge0StatusDescription: statusDesc || 'Internal Error',
    };
  }

  const memoryLimitKb = Math.max(32 * 1024, Math.round(memoryLimitMb * 1024));
  const combinedErrText = `${statusDesc}\n${message}\n${stderr}`.toLowerCase();
  const looksLikeMemoryExceeded =
    combinedErrText.includes('memory limit') ||
    combinedErrText.includes('out of memory') ||
    combinedErrText.includes('cannot allocate memory') ||
    (statusId >= 7 && memoryKb > 0 && memoryKb >= memoryLimitKb * 0.95);

  if (statusId >= 7 || statusId <= 0) {
    return {
      success: false,
      status: looksLikeMemoryExceeded ? 'memory_limit_exceeded' : 'runtime_error',
      stdout,
      stderr: looksLikeMemoryExceeded
        ? (stderr || message || `Memory Limit Exceeded (${memoryLimitMb} MB limit).`)
        : (stderr || message || statusDesc || `Runtime Error (Status ${statusId})`),
      executionTime: executionTimeMs,
      memoryKb,
      memoryUsageMb,
      judge0StatusId: statusId,
      judge0StatusDescription: statusDesc || (looksLikeMemoryExceeded ? 'Memory Limit Exceeded' : 'Runtime Error'),
    };
  }

  // statusId === 3 (Accepted) or 4 (when no expected_output was sent)
  return {
    success: true,
    status: 'passed',
    stdout,
    stderr,
    executionTime: executionTimeMs,
    memoryKb,
    memoryUsageMb,
    judge0StatusId: statusId,
    judge0StatusDescription: statusDesc || 'Accepted',
  };
}

async function submitSingleToJudge0(config, resolvedLangId, sourceCode, inputStr, limits) {
  const createUrl = `${config.baseUrl}/submissions?base64_encoded=true&wait=false`;
  const payload = {
    language_id: resolvedLangId,
    source_code: encodeBase64(sourceCode),
    stdin: encodeBase64(inputStr),
    cpu_time_limit: limits.cpuTimeLimitSec,
    wall_time_limit: limits.wallTimeLimitSec,
    memory_limit: limits.memoryLimitKb,
    max_file_size: 4096,
  };

  const createResponse = await fetchWithTimeout(
    createUrl,
    {
      method: 'POST',
      headers: buildAuthHeaders(config, true),
      body: JSON.stringify(payload),
    },
    config.timeoutMs
  );

  if (createResponse.status === 401 || createResponse.status === 403) {
    const authErr = new Error('Judge0 authentication failed.');
    authErr.code = 'JUDGE0_AUTH_FAILED';
    throw authErr;
  }

  if (!createResponse.ok) {
    const err = new Error(`Judge0 submission creation failed with HTTP ${createResponse.status}`);
    err.code = 'JUDGE0_SUBMIT_FAILED';
    throw err;
  }

  const createData = await createResponse.json();

  // Direct response mock compatibility (status returned inline without token)
  if (!createData?.token && createData?.status?.id) {
    return mapJudge0SubmissionResult(createData, {
      useBase64: false,
      memoryLimitMb: limits.memoryLimitMb,
    });
  }

  const token = createData?.token;
  if (!token || typeof token !== 'string') {
    const err = new Error('Judge0 did not return a valid submission token.');
    err.code = 'JUDGE0_TOKEN_MISSING';
    throw err;
  }

  const fields = 'token,stdout,stderr,compile_output,message,time,memory,status,status_id';
  const pollUrl = `${config.baseUrl}/submissions/${encodeURIComponent(token)}?base64_encoded=true&fields=${fields}`;

  for (let attempt = 0; attempt < config.maxPollAttempts; attempt++) {
    if (attempt > 0) {
      await sleep(config.pollIntervalMs);
    }

    const pollRes = await fetchWithTimeout(
      pollUrl,
      {
        method: 'GET',
        headers: buildAuthHeaders(config, false),
      },
      config.timeoutMs
    );

    if (pollRes.status === 401 || pollRes.status === 403) {
      const authErr = new Error('Judge0 authentication failed during result polling.');
      authErr.code = 'JUDGE0_AUTH_FAILED';
      throw authErr;
    }

    if (!pollRes.ok) {
      const err = new Error(`Judge0 polling failed with HTTP ${pollRes.status}`);
      err.code = 'JUDGE0_POLL_FAILED';
      throw err;
    }

    const pollData = await pollRes.json();
    const statusId = Number(pollData?.status?.id ?? pollData?.status_id ?? 0);
    if (statusId > 2) {
      return mapJudge0SubmissionResult(pollData, {
        useBase64: true,
        memoryLimitMb: limits.memoryLimitMb,
      });
    }
  }

  const pollTimeoutErr = new Error('Judge0 polling timed out before execution finished.');
  pollTimeoutErr.code = 'JUDGE0_POLL_TIMEOUT';
  throw pollTimeoutErr;
}

export async function executeBatchViaJudge0(spec, code, testCases = [], timeoutMs = 5000, memoryLimitMb = 256) {
  const config = getJudge0Config();
  if (!config.configured) {
    throw new Error('Code execution requires a configured private Judge0 sandbox (JUDGE0_URL).');
  }

  const resolvedLanguage = await resolveJudge0Language(spec);
  if (!resolvedLanguage?.id) {
    throw new Error(`Cloud sandbox has no language mapping for ${spec.id}`);
  }

  const sourceToSubmit = prepareSourceForJudge0(spec, code);
  const cases = Array.isArray(testCases) && testCases.length > 0 ? testCases : [{ input: '' }];

  const clampedTimeoutMs = Math.max(500, Math.min(Number(timeoutMs) || 5000, 15000));
  const clampedMemoryMb = Math.max(32, Math.min(Number(memoryLimitMb) || spec.memoryLimitMb || 256, 512));
  const cpuTimeLimitSec = Math.max(1, Math.min(Math.ceil(clampedTimeoutMs / 1000), 15));
  const wallTimeLimitSec = Math.min(Math.max(cpuTimeLimitSec * 2 + 2, 5), 25);
  const memoryLimitKb = Math.round(clampedMemoryMb * 1024);

  const limits = {
    cpuTimeLimitSec,
    wallTimeLimitSec,
    memoryLimitKb,
    memoryLimitMb: clampedMemoryMb,
  };

  const startedAt = Date.now();
  const workerCount = Math.min(config.concurrency, cases.length);
  const results = new Array(cases.length);
  let nextIndex = 0;
  let compilationFailureResult = null;

  const runWorker = async () => {
    while (true) {
      const idx = nextIndex++;
      if (idx >= cases.length) return;
      if (compilationFailureResult) {
        results[idx] = { ...compilationFailureResult };
        continue;
      }

      const tc = cases[idx];
      const inputStr = tc?.input == null ? '' : String(tc.input);

      try {
        const res = await submitSingleToJudge0(config, resolvedLanguage.id, sourceToSubmit, inputStr, limits);
        results[idx] = res;
        if (res.status === 'compilation_error' && !compilationFailureResult) {
          compilationFailureResult = res;
        }
      } catch (err) {
        logger.warn(`[Judge0] Testcase ${idx} execution error (${spec.id}): ${err.message}`);
        results[idx] = {
          success: false,
          status: 'compiler_unavailable',
          stdout: '',
          stderr: err.code === 'JUDGE0_POLL_TIMEOUT'
            ? 'Code execution timed out while waiting for the sandbox.'
            : 'Code execution sandbox is temporarily unavailable.',
          executionTime: 0,
          memoryKb: 0,
          memoryUsageMb: 0,
          internalError: err.message,
        };
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, runWorker));

  const maxExecMs = results.reduce((max, r) => Math.max(max, Number(r?.executionTime || 0)), 0);
  const maxMemoryMb = results.reduce((max, r) => Math.max(max, Number(r?.memoryUsageMb || 0)), 0);
  const maxMemoryKb = results.reduce((max, r) => Math.max(max, Number(r?.memoryKb || 0)), 0);
  const compileError = results.find((r) => r?.status === 'compilation_error')?.stderr || undefined;
  const allUnavailable = results.every((r) => r?.status === 'compiler_unavailable');

  return {
    results,
    language: spec.id,
    judge0LanguageId: resolvedLanguage.id,
    judge0LanguageName: resolvedLanguage.name,
    compileError,
    toolchainError: allUnavailable ? 'Code execution sandbox is temporarily unavailable.' : undefined,
    metrics: {
      workerCount,
      compileTime: 0,
      executionTime: maxExecMs || (Date.now() - startedAt),
      totalTime: Date.now() - startedAt,
      memoryUsageMb: maxMemoryMb,
      memoryKb: maxMemoryKb,
      executionEngine: 'judge0_sandbox',
    },
  };
}

export async function verifyJudge0Connection({ forceRefresh = false } = {}) {
  const config = getJudge0Config();
  if (!config.configured) {
    return {
      configured: false,
      reachable: false,
      authenticated: false,
      supportedLanguages: {},
      message: 'JUDGE0_URL is not configured.',
    };
  }

  const startedAt = Date.now();
  try {
    let about = null;
    try {
      const aboutRes = await fetchWithTimeout(
        `${config.baseUrl}/about`,
        { method: 'GET', headers: buildAuthHeaders(config, false) },
        Math.min(config.timeoutMs, 10000)
      );
      if (aboutRes.ok) {
        about = await aboutRes.json().catch(() => null);
      }
    } catch {
      // Some Judge0 reverse proxies restrict /about while allowing /languages & /submissions
    }

    const catalog = await fetchJudge0Languages({ forceRefresh });
    const supportedLanguages = {};
    for (const [id, spec] of Object.entries(LANGUAGE_REGISTRY)) {
      const matched = Array.isArray(catalog) ? selectBestJudge0Language(id, catalog) : null;
      supportedLanguages[id] = {
        id,
        name: spec.name,
        available: Boolean(matched),
        judge0Id: matched?.id ?? null,
        judge0Name: matched?.name ?? null,
      };
    }

    return {
      configured: true,
      reachable: true,
      authenticated: true,
      version: about?.version || null,
      latencyMs: Date.now() - startedAt,
      totalJudge0Languages: Array.isArray(catalog) ? catalog.length : 0,
      supportedLanguages,
      message: 'Judge0 sandbox connected and authenticated.',
    };
  } catch (err) {
    const isAuthFailure = err.errorCode === 'JUDGE0_AUTH_FAILED';
    return {
      configured: true,
      reachable: !isAuthFailure ? false : true,
      authenticated: !isAuthFailure ? false : false,
      latencyMs: Date.now() - startedAt,
      supportedLanguages: {},
      errorCode: err.errorCode || 'JUDGE0_UNAVAILABLE',
      message: isAuthFailure
        ? 'Judge0 authentication failed. Check JUDGE0_TOKEN.'
        : 'Unable to reach the configured Judge0 server.',
    };
  }
}
