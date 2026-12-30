import fs from 'node:fs';

const jobId = process.argv[2];
const replyArg = process.argv[3];
const model = process.argv[4] || 'gemini-4-neon-high';

if (!jobId) {
  console.error('Usage: node src/reply-job.mjs <jobId> <replyText | @filePath> [model]');
  process.exit(1);
}

let replyText = '';
if (replyArg && replyArg.startsWith('@')) {
  replyText = fs.readFileSync(replyArg.slice(1), 'utf8').trim();
} else if (replyArg) {
  replyText = replyArg;
} else {
  replyText = fs.readFileSync(0, 'utf8').trim();
}

const baseUrl = process.env.AGY_ADAPTER_BASE_URL || 'http://127.0.0.1:3790';
const res = await fetch(`${baseUrl}/reply/${encodeURIComponent(jobId)}`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ reply: replyText, model }),
});
const data = await res.json();
console.log(JSON.stringify(data));
if (!res.ok) {
  process.exit(1);
}
