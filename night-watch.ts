import fs from 'fs';
import path from 'path';
import { execSync } from 'child_process';
import { OmegaRuntime, ProviderRegistry, ChatCompletionsCompatibleProvider, EchoModelProvider, SkillRegistry, ToolRegistry } from '@future-agi/omega-core';
import agentJson from './omega.agent.json' with { type: "json" };
import { scaffoldTools } from './tools.js';
import { scaffoldSkills } from './skills.js';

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
}

function loadProgress(): ProgressState {
  if (fs.existsSync(PROGRESS_FILE)) {
    try {
      return JSON.parse(fs.readFileSync(PROGRESS_FILE, 'utf-8'));
    } catch (e) {
      log('Warning: Could not parse progress.json, starting fresh.');
    }
  }
  return { completed: [], failed: {}, updated: [], failedList: [] };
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

async function runScannerAgent(): Promise<Array<{ pkg: string; current: string; target: string; type: 'patch' | 'minor'; risk: number }>> {
  log('Scanner Agent: Running npm outdated on target repo in ./targets/sniplink...');
  let raw = '';
  try {
    raw = execSync('cmd /c "npm outdated --json"', { cwd: TARGET_DIR, encoding: 'utf-8' });
  } catch (error: any) {
    raw = error.stdout || '';
  }

  let outdated: Record<string, OutdatedEntry> = {};
  try {
    if (raw.trim()) {
      outdated = JSON.parse(raw);
    }
  } catch (e) {
    log(`Scanner Agent: Failed to parse npm outdated JSON output: ${raw}`);
  }

  const candidates: Array<{ pkg: string; current: string; target: string; type: 'patch' | 'minor'; risk: number }> = [];

  for (const [pkg, info] of Object.entries(outdated)) {
    const current = info.current || '0.0.0';
    const target = info.wanted || info.latest || current;
    const type = getUpdateType(current, target);

    log(`Package ${pkg}: current=${current}, target=${target}, type=${type}`);

    if (type === 'patch' || type === 'minor') {
      const risk = type === 'patch' ? 1 : 2;
      candidates.push({ pkg, current, target, type, risk });
    } else {
      log(`Skipping ${type} update for ${pkg} (only patch and minor updates are allowed).`);
    }
  }

  candidates.sort((a, b) => a.risk - b.risk);
  log(`Scanner Agent found ${candidates.length} patch/minor update candidates ranked by risk.`);
  return candidates;
}

async function runUpdaterAgent(candidates: Array<{ pkg: string; current: string; target: string; type: 'patch' | 'minor'; risk: number }>) {
  log('Updater Agent: Starting package update workflow...');
  const state = loadProgress();

  try {
    execSync('git checkout main || git checkout master', { cwd: TARGET_DIR, stdio: 'ignore' });
  } catch (e) {
    // ignore
  }

  for (const candidate of candidates) {
    if (state.completed.includes(candidate.pkg) || state.failed[candidate.pkg]) {
      log(`Skipping ${candidate.pkg} as it is already processed in state.`);
      continue;
    }

    log(`Processing package: ${candidate.pkg} (${candidate.current} -> ${candidate.target}, type: ${candidate.type})`);
    const branchName = `night-watch/update-${candidate.pkg.replace(/[/@]/g, '-')}-${candidate.target}`;

    try {
      execSync(`git checkout -b ${branchName}`, { cwd: TARGET_DIR, stdio: 'inherit' });

      // Update package.json directly or via npm install
      const pkgJsonPath = path.join(TARGET_DIR, 'package.json');
      const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf-8'));
      if (pkgJson.dependencies && pkgJson.dependencies[candidate.pkg]) {
        pkgJson.dependencies[candidate.pkg] = `^${candidate.target}`;
      } else if (pkgJson.devDependencies && pkgJson.devDependencies[candidate.pkg]) {
        pkgJson.devDependencies[candidate.pkg] = `^${candidate.target}`;
      }
      fs.writeFileSync(pkgJsonPath, JSON.stringify(pkgJson, null, 2));

      log(`Running npm install for ${candidate.pkg}@${candidate.target}...`);
      execSync('cmd /c "npm install"', { cwd: TARGET_DIR, stdio: 'inherit' });

      log(`Running build for target repo...`);
      execSync('cmd /c "npm run build"', { cwd: TARGET_DIR, stdio: 'inherit' });

      log(`Build passed for ${candidate.pkg}. Committing changes...`);
      execSync('git add package.json package-lock.json', { cwd: TARGET_DIR, stdio: 'inherit' });
      execSync(`git commit -m "chore(deps): update ${candidate.pkg} to ${candidate.target} (${candidate.type})"`, { cwd: TARGET_DIR, stdio: 'inherit' });

      state.completed.push(candidate.pkg);
      state.updated.push({ pkg: candidate.pkg, from: candidate.current, to: candidate.target, branch: branchName });
      saveProgress(state);
      log(`Successfully updated and committed ${candidate.pkg}. Progress saved.`);

      execSync('git checkout main || git checkout master', { cwd: TARGET_DIR, stdio: 'ignore' });

    } catch (err: any) {
      log(`Build failed or error occurred while updating ${candidate.pkg}: ${err.message}`);
      try {
        execSync('git checkout .', { cwd: TARGET_DIR, stdio: 'inherit' });
        execSync('git clean -fd', { cwd: TARGET_DIR, stdio: 'inherit' });
        execSync('git checkout main || git checkout master', { cwd: TARGET_DIR, stdio: 'ignore' });
        execSync(`git branch -D ${branchName}`, { cwd: TARGET_DIR, stdio: 'ignore' });
      } catch (cleanErr) {
        // ignore
      }

      state.failed[candidate.pkg] = err.message || 'Build failed';
      state.failedList.push({ pkg: candidate.pkg, reason: err.message || 'Build failed' });
      saveProgress(state);
      log(`Reverted ${candidate.pkg} and recorded failure. Progress saved.`);
    }
  }

  writeMorningReport(state, candidates);
}

function writeMorningReport(state: ProgressState, candidates: Array<{ pkg: string; current: string; target: string; type: string }>) {
  log('Generating morning report...');
  
  let raw = '';
  try {
    raw = execSync('cmd /c "npm outdated --json"', { cwd: TARGET_DIR, encoding: 'utf-8' });
  } catch (e: any) {
    raw = e.stdout || '';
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

  const reportContent = `# Dependency Night Watch Morning Report
Generated at: ${new Date().toISOString()}

## ðŸš€ Successfully Updated Packages (${state.updated.length})
${state.updated.length === 0 ? '_No packages updated in this run._\n' : ''}
${state.updated.map(u => `- **${u.pkg}**: \`${u.from}\` âž” \`${u.to}\` (Branch: \`${u.branch}\`)`).join('\n')}

## âŒ Failed Updates & Rollbacks (${state.failedList.length})
${state.failedList.length === 0 ? '_No failed updates._\n' : ''}
${state.failedList.map(f => `- **${f.pkg}**: Failed build/update. Reason: \`${f.reason}\`. Changes reverted.`).join('\n')}

## ðŸ” Needs Human Review / Major Updates (${majorUpdates.length})
${majorUpdates.length === 0 ? '_No major updates pending review._\n' : ''}
${majorUpdates.map(m => `- **${m.pkg}**: \`${m.current}\` âž” \`${m.latest}\` (Major version update skipped by automated night watch policy; requires manual testing and review).`).join('\n')}

---
*Dependency Night Watch completed successfully.*
`;

  fs.writeFileSync(MORNING_REPORT_FILE, reportContent);
  log(`Morning report written to ${MORNING_REPORT_FILE}`);
}

async function main() {
  log('Starting Dependency Night Watch...');
  
  const apiKey = process.env.GEMINI_API_KEY || process.env.OMEGA_MODEL_API_KEY;
  const providers = new ProviderRegistry();
  if (apiKey) {
    providers.register(new ChatCompletionsCompatibleProvider({
      id: 'gemini-3.5-flash-lite',
      model: 'gemini-3.5-flash-lite',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/',
      apiKey
    }));
  } else {
    providers.register(new EchoModelProvider());
  }

  const tools = new ToolRegistry();
  for (const t of scaffoldTools) tools.register(t);
  const skills = new SkillRegistry();
  for (const s of scaffoldSkills) skills.register(s);

  const runtime = new OmegaRuntime({ providers, tools, skills });
  
  // Clear progress.json to fresh start a clean run
  if (fs.existsSync(PROGRESS_FILE)) {
    fs.unlinkSync(PROGRESS_FILE);
  }

  const candidates = await runScannerAgent();
  await runUpdaterAgent(candidates);

  log('Dependency Night Watch finished execution.');
}

main().catch(err => {
  log(`Fatal error in Dependency Night Watch: ${err.stack || err.message}`);
  process.exit(1);
});
