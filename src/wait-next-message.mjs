import http from 'node:http';

const ADAPTER_URL = process.env.AGY_ADAPTER_WAIT_URL || 'http://127.0.0.1:3790/wait';

function waitOnce() {
  return new Promise((resolve, reject) => {
    const req = http.get(ADAPTER_URL, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        body += chunk;
      });
      res.on('end', () => {
        if (res.statusCode !== 200) {
          reject(new Error(`HTTP ${res.statusCode}: ${body.slice(0, 200)}`));
          return;
        }
        try {
          resolve(JSON.parse(body));
        } catch (err) {
          reject(err);
        }
      });
    });
    req.setTimeout(0);
    req.on('error', reject);
  });
}

async function main() {
  while (true) {
    try {
      const data = await waitOnce();
      if (data?.job?.jobId) {
        console.log(JSON.stringify(data.job, null, 2));
        process.exit(0);
      }
    } catch {
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
}

main();
