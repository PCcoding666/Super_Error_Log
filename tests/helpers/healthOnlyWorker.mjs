/**
 * 极轻量纯 JS 测试替身 worker（无 tsx / SQLite / sharp 冷启动开销）：
 * 仅响应 /v1/health（按学生目录稳定返回 serviceId）与父进程 IPC（query-busy / stop / refresh-token），
 * 专供只测网关鉴权、微信绑定、限流与账号接口的用例使用。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const token = crypto.randomBytes(16).toString('hex');
const dir = process.env.SEL_STUDENT_DATA_DIR || '';
const idFile = dir ? path.join(dir, '.fake-service-id') : '';
let serviceId = 'svc_fake';
if (idFile) {
  fs.mkdirSync(dir, { recursive: true });
  if (fs.existsSync(idFile)) {
    serviceId = fs.readFileSync(idFile, 'utf8').trim();
  } else {
    serviceId = `svc_${crypto.randomUUID()}`;
    fs.writeFileSync(idFile, serviceId);
  }
}

const server = http.createServer((req, res) => {
  if (req.url === '/v1/health') {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'unauthorized' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, serviceId }));
    return;
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: { code: 'not_found' } }));
});

server.listen(0, '127.0.0.1', () => {
  const port = server.address().port;
  process.send?.({ type: 'ready', port, token });
});

process.on('message', msg => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'query-busy') {
    process.send?.({ type: 'busy', busy: false });
  } else if (msg.type === 'stop') {
    server.close(() => process.exit(0));
  } else if (msg.type === 'refresh-token') {
    process.send?.({ type: 'token', token });
  }
});

process.on('disconnect', () => {
  server.close(() => process.exit(0));
});
