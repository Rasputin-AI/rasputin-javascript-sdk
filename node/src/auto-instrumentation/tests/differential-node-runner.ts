import { runDifferentialSuite } from './differential-run.ts';

const failures = await runDifferentialSuite();
process.stdout.write(`RASPUTIN_DIFF${JSON.stringify({ failures })}`);
if (failures.length > 0) process.exitCode = 1;
