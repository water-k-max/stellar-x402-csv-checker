import { checkCsv } from './checker.mjs';

// Synthetic strings only: nothing is read from or saved to a CSV file.
const samples = [
  ['Valid quoted CSV', 'name,note\nAda,"Hello, world"\nLin,"Two\nlines"'],
  ['Wrong row shape', 'name,note\nAda\nLin,hello,extra'],
  ['Malformed CSV', 'name,note\nAda,"unfinished'],
];
for (const [label, csv] of samples) {
  console.log(`${label}:`);
  console.log(JSON.stringify(checkCsv(csv), null, 2));
}
