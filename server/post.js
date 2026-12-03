// POSTs gzipped JSON with a machine key and reads a JSON answer; used by a reporter. Redirects are
// never followed (the key would go to another host).
import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';

export function postJson(url, key, body, { timeout = 15000, max = 1024 * 1024 } = {}) {
  const data = zlib.gzipSync(JSON.stringify(body));
  const lib = url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = lib.request(url, {
      method: 'POST',
      timeout,
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
        'Content-Encoding': 'gzip',
        'Content-Length': data.length,
      },
    }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size <= max) chunks.push(c);
        else req.destroy(new Error('answer too large'));
      });
      res.on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, body: parsed });
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('timed out')));
    req.on('error', reject);
    req.end(data);
  });
}
