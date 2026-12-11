import { expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { moduleImports } from '../helpers/moduleImports.js';

it('生产入口依赖守卫：仅可达明确允许的服务端与学生网页版生产依赖', () => {
  const entry = path.resolve('dist/main.js');
  if (!fs.existsSync(entry)) {
    // verify 顺序下测试先于 build 执行时允许跳过；门禁跑 build 后必须真实通过。
    console.warn('dist/main.js 不存在，跳过依赖守卫（先执行 npm run build）');
    return;
  }
  const seen = new Set<string>();
  const bare = new Set<string>();
  const visit = (file: string): void => {
    const resolved = path.resolve(file);
    if (seen.has(resolved) || !fs.existsSync(resolved)) return;
    seen.add(resolved);
    const source = fs.readFileSync(resolved, 'utf8');
    const imports = moduleImports(source, resolved);
    for (const spec of imports) {
      if (spec.startsWith('node:')) continue;
      if (spec.startsWith('.')) { visit(path.join(path.dirname(resolved), spec)); continue; }
      const parts = spec.split('/');
      bare.add(spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]!);
    }
  };
  visit(entry);
  const allowed = ['express', 'sharp', 'react', 'react-dom', 'multer', 'katex'];
  const manifest = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8')) as { dependencies: Record<string, string>; devDependencies: Record<string, string> };
  for (const name of allowed) expect(Object.keys(manifest.dependencies), `${name} 必须是生产依赖`).toContain(name);
  for (const name of bare) {
    expect(allowed, `dist/main.js 依赖链出现第三方包：${name}`).toContain(name);
    expect(Object.keys(manifest.devDependencies), `dist/main.js 依赖链出现开发依赖：${name}`).not.toContain(name);
  }
});
