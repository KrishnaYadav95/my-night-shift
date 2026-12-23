# Dependency Night Watch

Two Omega agents that keep a project's npm dependencies up to date overnight, with no one watching. Built with Tirion, run on Omega (Future AGI), checked by SonarQube, using Google Gemini (`gemini-3.5-flash-lite`).

## What it does

1. **Scanner Agent** runs `npm outdated` on the target repo (`./targets/sniplink`), keeps only patch and minor updates, and ranks them by risk. Gemini writes a short risk assessment for each.
2. **Omega handoff:** the Scanner passes its ranked list to the Updater.
3. **Updater Agent** updates one package at a time on its own git branch, runs `npm run build`, and commits only if the build passes. If the build fails, it reverts the package, logs the reason and moves on.
4. **Morning report:** Gemini summarizes what was updated, what failed and what needs a human, in `runs/morning-report.md`.

## Schedule

- Heartbeat log line every 5 minutes
- One package update every 25 minutes
- Full rescan and report every hour
- Runs until stopped

## Crash-safe resume

Progress is saved to `runs/progress.json` after every package. To test it: close the terminal in the middle of an update, then start it again. The log shows it continuing from the last saved step, and finished packages are not repeated.

## Unattended run

The 6-hour unattended run went from 2026-12-23 06:31 UTC to 12:41 UTC (6h 9m). The Updater committed three passing updates (`@testing-library/react`, `react`, `react-dom`), then the daemon kept rescanning hourly with heartbeats every 5 minutes. The log is in `runs/night-watch-2026-12-23T06-31-53-880Z.log`.

## Run it (Windows)

```
npm install
set GEMINI_API_KEY=your_key_here
npm run night-watch
```

The target project goes in `./targets/sniplink` (a clone of `sniplink-frontend`). The agents only modify `./targets/sniplink` and `./runs`. Never commit your API key.

## Tools

- **Tirion:** used to build the project
- **Omega** (`@future-agi/omega-core`, `-sdk`, `-memory`): agents and handoff
- **SonarQube Cloud:** quality gate passing on `main`
- **Google Gemini:** risk assessments and the morning report

## Other commands

```
npm run typecheck
omega validate --spec omega.agent.json --json
```

## Scaffold notes

This project started from `omega init`. Generated files include `omega.agent.json`, `omega.workflow.json`, `omega.blueprint.json`, `omega.eval.json`, `omega.simulation.json`, `quickstart.ts`, `tools.ts`, `skills.ts` and `scripts/check-scaffold.ts`. The generated tools are stubs, and the real work happens in `night-watch.ts`.