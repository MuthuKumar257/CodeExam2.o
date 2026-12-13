import { spawn } from 'child_process';
import { promises as fs } from 'fs';
import path from 'path';
import os from 'os';
import { cpus } from 'os';
import {
  LANGUAGE_REGISTRY,
  normalizeLanguage,
  getLanguageSpec,
  resolveExecutable,
  testExecutable,
  deriveJavaHome,
  detectJavaMainClass,
  normalizeOutput,
} from './compilerRegistry.js';
import { executeBatchViaJudge0, isJudge0Configured } from './judge0Service.js';
import { logger } from '../utils/logger.js';

export { LANGUAGE_REGISTRY, normalizeLanguage, getLanguageSpec };

// Backward compatibility export matching old LANGUAGE_CONFIG structure
export const LANGUAGE_CONFIG = Object.freeze(
  Object.fromEntries(
    Object.entries(LANGUAGE_REGISTRY).map(([id, spec]) => [
      id,
      Object.freeze({
        extension: spec.extension,
        compiler: spec.compilerCommand,
        compilerArgs: spec.getCompilerArgs,
        runtime: spec.getRuntimeArgs,
      }),
    ])
  )
);

export function getLanguageConfig(language) {
  const spec = getLanguageSpec(language);
  return { language: spec.id, config: spec };
}

const MAX_CONCURRENT_TESTS = Math.max(
  1,
  Number(process.env.MAX_CONCURRENT_TESTS || Math.min(cpus().length, 4))
);
const MAX_OUTPUT_BYTES = 500000;

/**
 * Spawns a process with strict timeouts, process tree killing, and separate stdio capture
 */
function spawnProcess(command, args, options, input, timeoutMs = 5000) {
  const startedAt = Date.now();
  return new Promise((resolve) => {
    let child;
    let settled = false;
    let stdout = '';
    let stderr = '';
    let outputLimitExceeded = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ...result, executionTime: Date.now() - startedAt });
    };

    const timer = setTimeout(() => {
      try {
        if (child && !child.killed) {
          child.kill('SIGKILL');
        }
      } catch {}
      finish({
        success: false,
        status: 'time_limit_exceeded',
        stdout,
        stderr: `Time Limit Exceeded: Execution took longer than ${timeoutMs}ms.`,
      });
    }, timeoutMs);

    try {
      child = spawn(command, args, {
        ...options,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      if (err.code === 'ENOENT') {
        return finish({
          success: false,
          status: 'compiler_unavailable',
          stdout: '',
          stderr: `Executable not found: ${command} (${err.message})`,
          isMissingExecutable: true,
        });
      }
      return finish({
        success: false,
        status: 'runtime_error',
        stdout: '',
        stderr: err.message,
      });
    }

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
      if (stdout.length > MAX_OUTPUT_BYTES && !outputLimitExceeded) {
        outputLimitExceeded = true;
        try {
          if (!child.killed) child.kill('SIGKILL');
        } catch {}
        finish({
          success: false,
          status: 'output_limit_exceeded',
          stdout: stdout.slice(0, MAX_OUTPUT_BYTES),
          stderr: `Output Limit Exceeded: Output exceeded ${Math.round(MAX_OUTPUT_BYTES / 1024)}KB limit. Check for infinite loops with print statements.`,
        });
      }
    });

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });

    child.on('error', (err) => {
      if (err.code === 'ENOENT') {
        finish({
          success: false,
          status: 'compiler_unavailable',
          stdout: '',
          stderr: `Executable not found: ${command} (${err.message})`,
          isMissingExecutable: true,
        });
      } else {
        finish({
          success: false,
          status: 'runtime_error',
          stdout,
          stderr: err.message,
        });
      }
    });

    child.on('close', (exitCode, signal) => {
      if (settled || outputLimitExceeded) return;
      if (signal === 'SIGKILL' || signal === 'SIGTERM') {
        finish({
          success: false,
          status: 'time_limit_exceeded',
          stdout,
          stderr: 'Process terminated due to timeout or signal.',
        });
        return;
      }

      finish({
        success: exitCode === 0,
        status: exitCode === 0 ? 'passed' : 'runtime_error',
        stdout,
        stderr: exitCode === 0 ? '' : (stderr.trim() || `Process exited with error code ${exitCode}`),
        exitCode,
      });
    });

    try {
      child.stdin.end(input == null ? '' : String(input));
    } catch {
      // Stream could already be closed if process errored immediately
    }
  });
}

/**
 * Sandboxed Cloud Execution via Judge0 API
 * Used as the primary execution engine whenever JUDGE0_URL is configured (all environments)
 * and required in production unless local execution is explicitly permitted.
 */
async function executeViaCloudSandbox(spec, code, testCases = [], timeoutMs = 5000, memoryLimitMb = 256) {
  return executeBatchViaJudge0(spec, code, testCases, timeoutMs, memoryLimitMb);
}

/**
 * Main batch executor: executes user code against test cases in an isolated workspace
 */
export async function executeCodeBatchInSandbox(language, code, testCases = [], timeoutMs = 5000, memoryLimitMb = 256) {
  const spec = getLanguageSpec(language);
  const cases = Array.isArray(testCases) ? testCases : [];
  const startedAt = Date.now();

  // Execute via deployed Judge0 whenever JUDGE0_URL is configured, or in production when local execution is disallowed.
  const allowProductionLocalExecution = process.env.ALLOW_LOCAL_TOOLCHAIN_EXECUTION === 'true' && !isJudge0Configured();
  const mustUseJudge0 = isJudge0Configured() || (!['development', 'test'].includes(process.env.NODE_ENV) && !allowProductionLocalExecution);
  if (mustUseJudge0) {
    try {
      return await executeViaCloudSandbox(spec, code, cases, timeoutMs, memoryLimitMb);
    } catch (sandboxErr) {
      logger.error(`[CodeRunner] Isolated sandbox unavailable for ${spec.name}: ${sandboxErr.message}`);
      const isMissingUrl = !isJudge0Configured();
      return {
        results: cases.map(() => ({
          success: false,
          status: 'compiler_unavailable',
          stdout: '',
          stderr: 'Secure code execution is temporarily unavailable. Please try again shortly.',
          executionTime: 0,
          memoryKb: 0,
          memoryUsageMb: 0,
        })),
        metrics: { workerCount: 0, compileTime: 0, executionTime: 0, totalTime: Date.now() - startedAt },
        language: spec.id,
        toolchainError: isMissingUrl
          ? 'Code execution requires a configured private Judge0 sandbox (JUDGE0_URL).'
          : 'Secure code execution sandbox is temporarily unavailable.',
      };
    }
  }

  // 1. Resolve compiler and runtime executables (pair Java compiler/runtime from same JDK when possible)
  let compilerBin = null;
  if (spec.compilerCommand) {
    compilerBin = await resolveExecutable(spec.compilerCommand, spec.compilerEnvVar);
  }

  let runtimeBin = null;
  if (spec.runtimeCommand) {
    const pairedDir = compilerBin && path.isAbsolute(compilerBin) ? [path.dirname(compilerBin)] : [];
    runtimeBin = await resolveExecutable(spec.runtimeCommand, spec.runtimeEnvVar, pairedDir);
  }

  // 2. Test if local toolchain is usable on this host
  let localToolchainAvailable = true;
  if (compilerBin) {
    const compTest = await testExecutable(compilerBin, spec.id === 'java' ? ['-version'] : ['--version']);
    if (!compTest.available) {
      localToolchainAvailable = false;
      logger.warn(`[CodeRunner] Compiler check failed for ${spec.name} (${compilerBin}): ${compTest.version}`);
    }
  }
  if (runtimeBin && localToolchainAvailable) {
    const runTest = await testExecutable(runtimeBin, spec.id === 'java' ? ['-version'] : ['--version']);
    if (!runTest.available) {
      localToolchainAvailable = false;
      logger.warn(`[CodeRunner] Runtime check failed for ${spec.name} (${runtimeBin}): ${runTest.version}`);
    }
  }

  // 3. Fallback to Cloud Sandbox if local toolchain is missing
  if (!localToolchainAvailable) {
    logger.warn(`[CodeRunner] Local toolchain for ${spec.name} is missing. Attempting sandbox fallback...`);
    try {
      const sandboxBatch = await executeViaCloudSandbox(spec, code, cases, timeoutMs);
      return sandboxBatch;
    } catch (sandboxErr) {
      logger.error(`[CodeRunner] Sandbox fallback failed for ${spec.name}: ${sandboxErr.message}`);
      const unavailableResults = cases.map(() => ({
        success: false,
        status: 'compiler_unavailable',
        stdout: '',
        stderr: `Toolchain unavailable: Compiler/Runtime for ${spec.name} is not installed on this host.`,
        executionTime: 0,
        memory: 0,
      }));
      return {
        results: unavailableResults,
        metrics: { workerCount: 0, compileTime: 0, executionTime: 0, totalTime: Date.now() - startedAt },
        language: spec.id,
        toolchainError: `Compiler for ${spec.name} is unavailable.`,
      };
    }
  }

  // 4. Local Execution in Isolated Temporary Directory
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), `codeexam-${spec.id}-`));
  const sourceName = spec.sourceFilename(code);
  const sourceFile = path.join(rootDir, sourceName);
  const outputName = spec.outputFilename ? spec.outputFilename() : null;
  const executablePath = outputName ? path.join(rootDir, outputName) : null;

  let compileTime = 0;
  const compileStarted = Date.now();

  try {
    // Write student's source code safely
    await fs.writeFile(sourceFile, String(code ?? ''), 'utf8');
    if (spec.id === 'csharp') {
      await fs.writeFile(
        path.join(rootDir, 'CodeExamRunner.csproj'),
        '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>Exe</OutputType><TargetFramework>net8.0</TargetFramework><ImplicitUsings>enable</ImplicitUsings><Nullable>enable</Nullable></PropertyGroup></Project>',
        'utf8'
      );
    }

    // Safe isolated environment: NEVER leak database or server credentials!
    const resolvedJavaHome = deriveJavaHome(compilerBin || runtimeBin);
    const safeEnv = {
      PATH: process.env.PATH,
      ...(resolvedJavaHome ? { JAVA_HOME: resolvedJavaHome } : {}),
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      ...(process.env.WINDIR ? { WINDIR: process.env.WINDIR } : {}),
      ...(process.env.LD_LIBRARY_PATH ? { LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH } : {}),
      TMPDIR: rootDir,
      TEMP: rootDir,
      TMP: rootDir,
      HOME: rootDir,
      LANG: 'en_US.UTF-8',
      NODE_ENV: 'test',
    };

    // A. Compilation Step (if language requires compilation)
    if (spec.isCompiled && compilerBin) {
      const compilerArgs = spec.getCompilerArgs(sourceFile, executablePath, rootDir, code);
      const compileResult = await spawnProcess(
        compilerBin,
        compilerArgs,
        { cwd: rootDir, env: safeEnv },
        '',
        spec.compileTimeoutMs || 10000
      );

      compileTime = Date.now() - compileStarted;

      if (!compileResult.success) {
        // If compilation failed because compiler binary was missing (ENOENT)
        if (compileResult.status === 'compiler_unavailable') {
          // Attempt sandbox fallback
          try {
            return await executeViaCloudSandbox(spec, code, cases, timeoutMs);
          } catch {
            const results = cases.map(() => ({
              success: false,
              status: 'compiler_unavailable',
              stdout: '',
              stderr: compileResult.stderr,
              executionTime: compileResult.executionTime,
            }));
            return {
              results,
              metrics: { workerCount: 0, compileTime, executionTime: 0, totalTime: Date.now() - startedAt },
              language: spec.id,
              toolchainError: compileResult.stderr,
            };
          }
        }

        // Standard student compilation error (syntax error, missing semicolon, etc.)
        const results = cases.map(() => ({
          success: false,
          status: 'compilation_error',
          stdout: '',
          stderr: compileResult.stderr || 'Compilation failed.',
          executionTime: compileResult.executionTime,
          memory: 0,
        }));

        return {
          results,
          metrics: { workerCount: 0, compileTime, executionTime: 0, totalTime: Date.now() - startedAt },
          language: spec.id,
          compileError: compileResult.stderr,
        };
      }
    }

    // B. Execution Step against all test cases
    const workerCount = Math.min(MAX_CONCURRENT_TESTS, Math.max(1, cases.length || 1));
    const executionStarted = Date.now();
    let nextIndex = 0;
    const results = new Array(cases.length);

    const runWorker = async () => {
      while (true) {
        const index = nextIndex++;
        if (index >= cases.length) return;

        const currentTc = cases[index];
        const runtimeArgs = spec.getRuntimeArgs(executablePath || sourceFile, rootDir, code);
        const command = runtimeBin || executablePath;

        results[index] = await spawnProcess(
          command,
          runtimeArgs,
          { cwd: rootDir, env: safeEnv },
          currentTc?.input,
          timeoutMs
        );
      }
    };

    await Promise.all(Array.from({ length: workerCount }, runWorker));

    return {
      results,
      language: spec.id,
      metrics: {
        workerCount,
        compileTime,
        executionTime: Date.now() - executionStarted,
        totalTime: Date.now() - startedAt,
        executionEngine: 'local_sandbox',
      },
    };
  } finally {
    // Guaranteed cleanup of temporary workspace and generated artifacts
    await fs.rm(rootDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Single code execution helper
 */
export async function executeCodeInSandbox(language, code, input = '', timeoutMs = 5000, memoryLimitMb = 256) {
  const batch = await executeCodeBatchInSandbox(language, code, [{ input }], timeoutMs, memoryLimitMb);
  const first = batch.results[0];
  if (!first) {
    return {
      success: false,
      status: 'runtime_error',
      stdout: '',
      stderr: 'No execution result returned.',
      executionTime: 0,
      memoryUsageMb: 0,
      memoryKb: 0,
    };
  }
  return {
    ...first,
    memoryUsageMb: first.memoryUsageMb ?? batch.metrics?.memoryUsageMb ?? 0,
    memoryKb: first.memoryKb ?? batch.metrics?.memoryKb ?? 0,
  };
}
