import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { OmegaRuntime, ProviderRegistry, createProviderFromModel, runAgent, EchoModelProvider, SkillRegistry, ToolRegistry, type AgentSpec } from '@future-agi/omega-core';
import agentJson from './omega.agent.json' with { type: "json" };
import { scaffoldTools } from './tools.js';
import { scaffoldSkills } from './skills.js';

// Load .env at startup
function loadEnv() {
  const envPath = path.resolve('.env');
  if (fs.existsSync(envPath)) {
    try {
      const content = fs.readFileSync(envPath, 'utf-8');
      for (const line of content.split('\n')) {
        const trimmed = line.trim();
        if (trimmed && !trimmed.startsWith('#')) {
          const eqIdx = trimmed.indexOf('=');
          if (eqIdx > 0) {
            const key = trimmed.slice(0, eqIdx).trim();
            const val = trimmed.slice(eqIdx + 1).trim().replace(/^["'](.*)["']$/, '$1');
            if (!process.env[key]) {
              process.env[key] = val;
            }
          }
        }
      }
    } catch (e) {
      // ignore
    }
  }
}
loadEnv();

const RUNS_DIR = path.resolve('runs');
const TARGET_DIR = path.resolve('targets/sniplink');
const PROGRESS_FILE = path.join(RUNS_DIR, 'progress.json');
const MORNING_REPORT_FILE = path.join(RUNS_DIR, 'morning-report.md');
const TIMESTAMP = new Date().toISOString().replace(/[:.]/g, '-');
const LOG_FILE = path.join(RUNS_DIR, `night-watch-${TIMESTAMP}.log`);

fs.mkdirSync(RUNS_DIR, { recursive: true });

function log(message: string) {
  const line = `[${new Date().toISOString()}] ${message}`;
  console.log(line);
  try {
    fs.appendFileSync(LOG_FILE, line + '\n');
  } catch (e) {
    // ignore
  }
}

function getNpmCliPath(): string {
  const localNpmCli = path.resolve('node_modules/npm/bin/npm-cli.js');
  if (fs.existsSync(localNpmCli)) {
    return localNpmCli;
  }
  const globalCandidate = path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
  if (fs.existsSync(globalCandidate)) {
    return globalCandidate;
  }
  const libCandidate = path.join(path.dirname(process.execPath), '../lib/node_modules/npm/bin/npm-cli.js');
  if (fs.existsSync(libCandidate)) {
    return libCandidate;
  }
  return 'npm';
}

const npmCli = getNpmCliPath();
const useNodeForNpm = fs.existsSync(npmCli);
const gitExecutable = process.platform === 'win32' ? 'git.exe' : 'git';

function runNpm(args: string[], options: any = {}) {
  try {
    if (useNodeForNpm) {
      return execFileSync(process.execPath, [npmCli, ...args], { cwd: TARGET_DIR, ...options });
    } else {
      return execFileSync('npm', args, { cwd: TARGET_DIR, ...options });
    }
  } catch (err: any) {
    log(`Error executing npm ${args.join(' ')}: ${err.message || err}`);
    throw err;
  }
}

function runGit(args: string[], options: any = {}) {
  try {
    return execFileSync(gitExecutable, args, { cwd: TARGET_DIR, ...options });
  } catch (err: any) {
    log(`Error executing git ${args.join(' ')}: ${err.message || err}`);
    throw err;
  }
}

async function withRateLimitRetry<T>(fn: () => Promise<T>): Promise<T> {
  while (true) {
    try {
      return await fn();
    } catch (err: any) {
      const msg = err?.message || String(err);
      if (msg.includes('RESOURCE_EXHAUSTED') || msg.includes('429') || msg.includes('rate limit') || msg.includes('quota')) {
        log(`Rate limit error encountered: ${msg}. Waiting 60 seconds before retrying (rate-limit retry policy)...`);
        await new Promise(resolve => setTimeout(resolve, 60000));
        continue;
      }
      throw err;
    }
  }
}

interface OutdatedEntry {
  current?: string;
  wanted?: string;
  latest?: string;
  type?: string;
}

interface ProgressState {
  completed: string[];
  failed: Record<string, string>;
  updated: Array<{ pkg: string; from: string; to: string; branch: string }>;
  failedList: Array<{ pkg: string; reason: string }>;
  rankedCandidates: Array<{ pkg: string; current: string; target: string; type: 'patch' | 'minor'; risk: number; assessment: string }>;
  lastReportGeneratedAt?: number;
}

function loadProgress(): ProgressState {
  if (fs.existsSync(PROGRESS_FILE)) {
    try {
      return JSON.parse(fs.readFileSync(PROGRESS_FILE, 'utf-8'));
    } catch (e) {
      log('Warning: Could not parse progress.json, starting fresh.');
    }
  }
  return { completed: [], failed: {}, updated: [], failedList: [], rankedCandidates: [] };
}

function saveProgress(state: ProgressState) {
  fs.writeFileSync(PROGRESS_FILE, JSON.stringify(state, null, 2));
}

function parseVersion(v: string): [number, number, number] {
  const parts = v.replace(/^v/, '').split('.').map(Number);
  return [parts[0] || 0, parts[1] || 0, parts[2] || 0];
}

function getUpdateType(current: string, target: string): 'patch' | 'minor' | 'major' | 'none' {
  const [cMaj, cMin, cPat] = parseVersion(current);
  const [tMaj, tMin, tPat] = parseVersion(target);
  if (tMaj > cMaj) return 'major';
  if (tMin > cMin) return 'minor';
  if (tPat > cPat) return 'patch';
  return 'none';
}

const MODEL_ID = "google:gemini-3.5-flash-lite";

const scannerAgentSpec: AgentSpec = {
  id: "scanner-agent",
  name: "Dependency Scanner Agent",
  instructions: "Run npm outdated on target repo, filter for patch and minor updates only, assess risk for each using Google Gemini (google:gemini-3.5-flash-lite), and hand off the ranked list to the updater agent.",
  model: MODEL_ID,
  tools: [],
  skills: [],
  handoffs: ["updater-agent"]
};

const updaterAgentSpec: AgentSpec = {
  id: "updater-agent",
  name: "Dependency Updater Agent",
  instructions: "Receive ranked update candidates via handoff, update one package at a time, run npm run build, commit to branch on success or revert on failure, and generate the morning report using Google Gemini.",
  model: MODEL_ID,
  tools: [],
  skills: []
};

const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || process.env.OMEGA_MODEL_API_KEY;
const googleProvider = createProviderFromModel(MODEL_ID, apiKey ? { apiKey } : {});
const providerRegistry = new ProviderRegistry().register(googleProvider).register(new EchoModelProvider());
const explicitProviders = [googleProvider];

log(`Initialized Google Gemini provider for model ${MODEL_ID} with API key presence: ${!!apiKey}`);

async function runScannerAgent(runtime: OmegaRuntime): Promise<Array<{ pkg: string; current: string; target: string; type: 'patch' | 'minor'; risk: number; assessment: string }>> {
  log('Scanner Agent: Running npm outdated on target repo in ./targets/sniplink...');
  let raw = '';
  try {
    const out = runNpm(['outdated', '--json'], { encoding: 'utf-8' });
    raw = typeof out === 'string' ? out : out.toString('utf-8');
  } catch (error: any) {
    // npm outdated exits with 1 when packages are outdated, but stdout holds the JSON.
    raw = error.stdout ? (typeof error.stdout === 'string' ? error.stdout : error.stdout.toString('utf-8')) : '';
    if (!raw.trim()) {
      const realErr = error.message || error;
      log(`Scanner Agent: npm outdated failed to execute or produced no output. Real error: ${realErr}`);
      throw new Error(`npm outdated failed to run: ${realErr}`);
    }
  }

  let outdated: Record<string, OutdatedEntry> = {};
  try {
    if (raw.trim()) {
      outdated = JSON.parse(raw);
    }
  } catch (e: any) {
    log(`Scanner Agent: Failed to parse npm outdated JSON output: ${raw}. Error: ${e.message}`);
    throw new Error(`Failed to parse npm outdated JSON: ${e.message}`);
  }

  const candidates: Array<{ pkg: string; current: string; target: string; type: 'patch' | 'minor'; risk: number; assessment: string }> = [];

  for (const [pkg, info] of Object.entries(outdated)) {
    const current = info.current || '0.0.0';
    const target = info.wanted || info.latest || current;
    const type = getUpdateType(current, target);

    log(`Package ${pkg}: current=${current}, target=${target}, type=${type}`);

    if (type === 'patch' || type === 'minor') {
      const risk = type === 'patch' ? 1 : 2;
      let assessment = `Standard ${type} update for ${pkg} from ${current} to ${target}.`;
      try {
        const prompt = `Write a concise risk assessment for updating npm package '${pkg}' from version '${current}' to '${target}' (update type: ${type}). Risk level: ${risk}.`;
        const res = await withRateLimitRetry(() => runAgent(scannerAgentSpec, prompt, {
          providers: explicitProviders,
          sessionId: `scanner-${Date.now()}`
        }));
        if (res && res.content) {
          assessment = res.content.trim();
          log(`[Gemini Response Received] Scanner risk assessment for ${pkg}: ${assessment.slice(0, 100)}...`);
        }
      } catch (err: any) {
        log(`Warning: Gemini risk assessment call failed for ${pkg}, using default description. Error: ${err.message}`);
      }

      candidates.push({ pkg, current, target, type, risk, assessment });
    } else {
      log(`Skipping ${type} update for ${pkg} (only patch and minor updates are allowed).`);
    }
  }

  candidates.sort((a, b) => a.risk - b.risk);
  log(`Scanner Agent found ${candidates.length} patch/minor update candidates ranked by risk.`);

  log('Scanner Agent: Handing off ranked update list to Updater Agent...');
  try {
    await withRateLimitRetry(() => runAgent(updaterAgentSpec, `Handoff from Scanner Agent: Ranked update candidates:\n${JSON.stringify(candidates, null, 2)}`, {
      providers: explicitProviders,
      sessionId: `handoff-${Date.now()}`
    }));
    log('[Gemini Response Received] Omega handoff to Updater Agent completed successfully.');
  } catch (handoffErr: any) {
    log(`Warning during Omega handoff: ${handoffErr.message}`);
  }

  return candidates;
}

async function runUpdaterAgentStep(runtime: OmegaRuntime, candidates: Array<{ pkg: string; current: string; target: string; type: 'patch' | 'minor'; risk: number; assessment: string }>, forceReport: boolean = false) {
  log('Updater Agent: Evaluating next package update step...');
  const state = loadProgress();
  state.rankedCandidates = candidates;

  const nextCandidate = candidates.find(c => !state.completed.includes(c.pkg) && !state.failed[c.pkg]);

  let packageUpdatedOrFailed = false;

  if (nextCandidate) {
    log(`Processing package: ${nextCandidate.pkg} (${nextCandidate.current} -> ${nextCandidate.target}, type: ${nextCandidate.type})`);
    log(`Risk Assessment: ${nextCandidate.assessment}`);

    try {
      try {
        runGit(['checkout', 'main'], { stdio: 'ignore' });
      } catch (e) {
        try {
          runGit(['checkout', 'master'], { stdio: 'ignore' });
        } catch (e2) {}
      }

      const branchName = `night-watch/update-${nextCandidate.pkg.replace(/[/@]/g, '-')}-${nextCandidate.target}`;
      runGit(['checkout', '-b', branchName], { stdio: 'inherit' });

      const pkgJsonPath = path.join(TARGET_DIR, 'package.json');
      const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf-8'));
      if (pkgJson.dependencies && pkgJson.dependencies[nextCandidate.pkg]) {
        pkgJson.dependencies[nextCandidate.pkg] = `^${nextCandidate.target}`;
      } else if (pkgJson.devDependencies && pkgJson.devDependencies[nextCandidate.pkg]) {
        pkgJson.devDependencies[nextCandidate.pkg] = `^${nextCandidate.target}`;
      }
      fs.writeFileSync(pkgJsonPath, JSON.stringify(pkgJson, null, 2));

      log(`Running npm install for ${nextCandidate.pkg}@${nextCandidate.target}...`);
      runNpm(['install'], { stdio: 'inherit' });

      log(`Running build for target repo...`);
      runNpm(['run', 'build'], { stdio: 'inherit' });

      log(`Build passed for ${nextCandidate.pkg}. Committing changes...`);
      runGit(['add', 'package.json', 'package-lock.json'], { stdio: 'inherit' });
      runGit(['commit', '-m', `chore(deps): update ${nextCandidate.pkg} to ${nextCandidate.target} (${nextCandidate.type})`], { stdio: 'inherit' });

      state.completed.push(nextCandidate.pkg);
      state.updated.push({ pkg: nextCandidate.pkg, from: nextCandidate.current, to: nextCandidate.target, branch: branchName });
      packageUpdatedOrFailed = true;
      saveProgress(state);
      log(`Successfully updated and committed ${nextCandidate.pkg}. Progress saved.`);

      try {
        runGit(['checkout', 'main'], { stdio: 'ignore' });
      } catch (e) {
        try {
          runGit(['checkout', 'master'], { stdio: 'ignore' });
        } catch (e2) {}
      }

    } catch (err: any) {
      log(`Build failed or error occurred while updating ${nextCandidate.pkg}: ${err.message}`);
      try {
        runGit(['checkout', '.'], { stdio: 'inherit' });
        runGit(['clean', '-fd'], { stdio: 'inherit' });
        try {
          runGit(['checkout', 'main'], { stdio: 'ignore' });
        } catch (e) {
          try {
            runGit(['checkout', 'master'], { stdio: 'ignore' });
          } catch (e2) {}
        }
      } catch (cleanErr) {
        // ignore
      }

      state.failed[nextCandidate.pkg] = err.message || 'Build failed';
      state.failedList.push({ pkg: nextCandidate.pkg, reason: err.message || 'Build failed' });
      packageUpdatedOrFailed = true;
      saveProgress(state);
      log(`Reverted ${nextCandidate.pkg} and recorded failure. Progress saved.`);
    }
  } else {
    log('Updater Agent: No pending package updates remaining on this tick.');
  }

  const now = Date.now();
  const oneHour = 60 * 60 * 1000;
  const timeSinceLastReport = now - (state.lastReportGeneratedAt || 0);

  if (packageUpdatedOrFailed || forceReport || timeSinceLastReport >= oneHour || !fs.existsSync(MORNING_REPORT_FILE)) {
    await writeMorningReport(runtime, state, candidates);
    state.lastReportGeneratedAt = now;
    saveProgress(state);
  } else {
    log('Skipping morning report generation (nothing changed and less than 1 hour since last report).');
  }
}

async function writeMorningReport(runtime: OmegaRuntime, state: ProgressState, candidates: Array<{ pkg: string; current: string; target: string; type: string; assessment: string }>) {
  log('Updater Agent: Generating morning report with Google Gemini...');
  
  let raw = '';
  try {
    const out = runNpm(['outdated', '--json'], { encoding: 'utf-8' });
    raw = typeof out === 'string' ? out : out.toString('utf-8');
  } catch (e: any) {
    raw = e.stdout ? (typeof e.stdout === 'string' ? e.stdout : e.stdout.toString('utf-8')) : '';
  }
  let outdated: Record<string, OutdatedEntry> = {};
  try {
    if (raw.trim()) outdated = JSON.parse(raw);
  } catch (e) {}

  const majorUpdates: Array<{ pkg: string; current: string; latest: string }> = [];
  for (const [pkg, info] of Object.entries(outdated)) {
    const current = info.current || '0.0.0';
    const target = info.latest || info.wanted || current;
    if (getUpdateType(current, target) === 'major') {
      majorUpdates.push({ pkg, current, latest: target });
    }
  }

  let aiSummary = '';
  try {
    const prompt = `Generate a professional morning report summary for Dependency Night Watch. Updated: ${JSON.stringify(state.updated)}, Failed: ${JSON.stringify(state.failedList)}, Major updates pending review: ${JSON.stringify(majorUpdates)}.`;
    const res = await withRateLimitRetry(() => runAgent(updaterAgentSpec, prompt, {
      providers: explicitProviders,
      sessionId: `report-${Date.now()}`
    }));
    if (res && res.content) {
      aiSummary = res.content.trim();
      log(`[Gemini Response Received] Morning report summary generated by Gemini.`);
    }
  } catch (err: any) {
    log(`Warning: Gemini morning report generation failed, using standard markdown layout. Error: ${err.message}`);
  }

  const reportContent = `# Dependency Night Watch Morning Report
Generated at: ${new Date().toISOString()}

${aiSummary ? `## 🤖 AI Summary\n${aiSummary}\n` : ''}

## 🚀 Successfully Updated Packages (${state.updated.length})
${state.updated.length === 0 ? '_No packages updated in this run._\n' : ''}
${state.updated.map(u => `- **${u.pkg}**: \`${u.from}\` ➔ \`${u.to}\` (Branch: \`${u.branch}\`)`).join('\n')}

## ❌ Failed Updates & Rollbacks (${state.failedList.length})
${state.failedList.length === 0 ? '_No failed updates._\n' : ''}
${state.failedList.map(f => `- **${f.pkg}**: Failed build/update. Reason: \`${f.reason}\`. Changes reverted.`).join('\n')}

## 🔍 Needs Human Review / Major Updates (${majorUpdates.length})
${majorUpdates.length === 0 ? '_No major updates pending review._\n' : ''}
${majorUpdates.map(m => `- **${m.pkg}**: \`${m.current}\` ➔ \`${m.latest}\` (Major version update skipped by automated night watch policy; requires manual testing and review).`).join('\n')}

---
*Dependency Night Watch completed successfully.*
`;

  fs.writeFileSync(MORNING_REPORT_FILE, reportContent);
  log(`Morning report written to ${MORNING_REPORT_FILE}`);
}

async function main() {
  log(`Starting Dependency Night Watch (${MODEL_ID}, explicit provider registration, Handoff, Loop)...`);

  const tools = new ToolRegistry();
  for (const t of scaffoldTools) tools.register(t);
  const skills = new SkillRegistry();
  for (const s of scaffoldSkills) skills.register(s);

  const runtime = new OmegaRuntime({ providers: providerRegistry, tools, skills });
  
  let rankedCandidates: Array<{ pkg: string; current: string; target: string; type: 'patch' | 'minor'; risk: number; assessment: string }> = [];

  log('Running initial scan and update cycle...');
  try {
    rankedCandidates = await runScannerAgent(runtime);
    await runUpdaterAgentStep(runtime, rankedCandidates, true);
  } catch (err: any) {
    log(`Error in initial cycle: ${err.message}`);
  }

  const FIVE_MINUTES = 5 * 60 * 1000;
  const TWENTY_FIVE_MINUTES = 25 * 60 * 1000;
  const ONE_HOUR = 60 * 60 * 1000;

  log('Setting up scheduled loops: Heartbeat every 5m, Package processing every 25m, Rescan & Hourly Report every 1h...');

  // 5-minute heartbeat log
  setInterval(() => {
    log('[Heartbeat] Dependency Night Watch daemon is active and running.');
  }, FIVE_MINUTES);

  // 25-minute package update loop
  setInterval(async () => {
    log('Scheduled Loop: Running package update step (every 25m)...');
    try {
      if (rankedCandidates.length === 0) {
        rankedCandidates = await runScannerAgent(runtime);
      }
      await runUpdaterAgentStep(runtime, rankedCandidates, false);
    } catch (err: any) {
      log(`Error in 25m update loop: ${err.message}`);
    }
  }, TWENTY_FIVE_MINUTES);

  // 1-hour rescan and forced hourly report loop
  setInterval(async () => {
    log('Scheduled Loop: Running hourly rescan and report generation (every 1h)...');
    try {
      rankedCandidates = await runScannerAgent(runtime);
      const state = loadProgress();
      await writeMorningReport(runtime, state, rankedCandidates);
      state.lastReportGeneratedAt = Date.now();
      saveProgress(state);
    } catch (err: any) {
      log(`Error in 1h rescan loop: ${err.message}`);
    }
  }, ONE_HOUR);

  log('Dependency Night Watch daemon is running continuously. Press Ctrl+C to stop.');
}

main().catch(err => {
  log(`Fatal error in Dependency Night Watch: ${err.stack || err.message}`);
  process.exit(1);
});
