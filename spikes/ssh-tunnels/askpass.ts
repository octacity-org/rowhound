// The askpass helper (spike #5). `ssh` runs it, with no terminal, for every prompt when SSH_ASKPASS points at it and
// SSH_ASKPASS_REQUIRE=force. Rowhound would pass the prompt to its window; this stand-in records the prompt in
// ASKPASS_LOG and answers from ASKPASS_ANSWERS, a JSON list of [substring, answer] pairs. No match: it exits 1, which
// ssh takes as "cancelled".
//
//   bun build --compile askpass.ts --outfile work/askpass
import { appendFileSync } from "node:fs";

const prompt = process.argv.slice(2).join(" ");
const log = process.env.ASKPASS_LOG;
const answers: [string, string][] = JSON.parse(process.env.ASKPASS_ANSWERS ?? "[]");
const match = answers.find(([needle]) => prompt.toLowerCase().includes(needle.toLowerCase()));
if (log) appendFileSync(log, `${JSON.stringify({ prompt, answered: match !== undefined })}\n`);
if (match === undefined) process.exit(1);
process.stdout.write(`${match[1]}\n`);
