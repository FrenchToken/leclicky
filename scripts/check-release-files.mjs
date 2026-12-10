// Check the staged source, including files Git would export even if now ignored.
import { execFileSync } from 'node:child_process';
const git = args => execFileSync('git', args, { maxBuffer: 128 * 1024 * 1024 });
const entries = git(['ls-files', '-s', '-z']).toString().split('\0').filter(Boolean);
const forbidden = /(?:^|\/)(?:\.env(?:\..+)?|\.local(?:-seed)?|\.worktrees|node_modules|credentials\.json|private-words\.json|export-deny\.json|runtime(?:-[^/]+)?|\.DS_Store)(?:\/|$)|\.(?:sqlite3?|db)(?:-(?:wal|shm|journal))?$|\.(?:pem|p12|key|jsonl)$/i;
let failed = false;
for (const entry of entries) {
  const split = entry.indexOf('\t');
  const [mode, oid] = entry.slice(0, split).split(' ');
  const name = entry.slice(split + 1);
  if (mode === '120000' || mode === '160000' || (forbidden.test(name) && !name.endsWith('.env.example'))) {
    console.error('Forbidden release entry:', name);
    failed = true;
  }
}
const unique = [...new Set(entries.map(row => row.slice(0, row.indexOf('\t')).split(' ')[1]))];
const batch = execFileSync('git', ['cat-file','--batch'], { input: unique.join('\n')+'\n', maxBuffer: 256*1024*1024 });
for(let start=0; start<batch.length;) {
  const end=batch.indexOf(10,start);
  const size=Number(batch.subarray(start,end).toString().split(' ')[2]);
  const blob=batch.subarray(end+1,end+1+size);
  if (blob.subarray(0,16).equals(Buffer.from('SQLite format 3\0'))) { console.error('SQLite file found in release index'); failed=true; }
  start=end+size+2;
}
if (failed) process.exitCode = 1;
else console.log('Checked', entries.length, 'release entries.');
