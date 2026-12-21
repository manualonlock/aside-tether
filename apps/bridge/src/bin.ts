import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runBug } from './bug.ts';
import { CLI_USAGE, CliError, PAIR_USAGE, parseCommand, USAGE } from './cli.ts';
import { runConfig, runSetup, runStop, runUninstall, runUpdate } from './commands.ts';
import { findPackageRoot, readPackageVersion } from './install.ts';
import { runLaunchWizard } from './launch.ts';
import { startBridge } from './main.ts';
import { runPair } from './pair.ts';

const here = dirname(fileURLToPath(import.meta.url));

export async function runCli(argv: string[] = process.argv.slice(2)): Promise<number> {
  let parsed;
  try {
    parsed = parseCommand(argv);
  } catch (e) {
    console.error(`aside-tether: ${(e as Error).message}`);
    if (e instanceof CliError) console.error(`\n${CLI_USAGE}`);
    return 2;
  }

  switch (parsed.command) {
    case 'help':
      console.log(CLI_USAGE);
      return 0;
    case 'version': {
      const root = findPackageRoot(here);
      console.log(`aside-tether v${readPackageVersion(root)}`);
      return 0;
    }
    case 'start':
      if (parsed.cli.help) {
        console.log(USAGE);
        return 0;
      }
      startBridge(parsed.cli.interactive ? await runLaunchWizard(parsed.cli) : parsed.cli);
      return 0;
    case 'stop':
      return runStop(parsed);
    case 'pair':
      if (parsed.help) {
        console.log(PAIR_USAGE);
        return 0;
      }
      await runPair({ copy: parsed.copy, port: parsed.port });
      return 0;
    case 'setup':
      return runSetup(parsed);
    case 'config':
      return runConfig(parsed);
    case 'update':
      return runUpdate(parsed);
    case 'uninstall':
      return runUninstall(parsed);
    case 'bug':
      return runBug(parsed);
  }
}
