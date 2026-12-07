import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const adapter = fileURLToPath(new URL('../calc/adapter.py', import.meta.url));

export function calculate(op, data = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.PYTHON || 'python', ['-B', adapter], {
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONDONTWRITEBYTECODE: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    const timeout = setTimeout(() => { child.kill(); reject(new Error('计算超时，请核对期数后重试')); }, 15000);
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.resume();
    child.on('error', error => { clearTimeout(timeout); reject(error); });
    child.on('close', code => {
      clearTimeout(timeout);
      try {
        const result = JSON.parse(stdout);
        if (code !== 0 || result.status === 'error') throw new Error(result.error || '计算输入有误');
        resolve(result);
      } catch (error) {
        reject(new Error(code ? '计算输入有误，请核对必填信息' : error.message));
      }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify({ ...data, op }));
  });
}
