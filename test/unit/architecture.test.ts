import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

/** Enforces the layering rules in CLAUDE.md so they cannot silently erode. */

const ROOT = join(import.meta.dirname, '../..');

function tsFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return tsFiles(path);
    return path.endsWith('.ts') ? [path] : [];
  });
}

function imports(file: string): string[] {
  const src = readFileSync(file, 'utf8');
  return [...src.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)['"]([^'"]+)['"]/g)].map((m) => m[1]!);
}

const moduleFiles = tsFiles(join(ROOT, 'src/modules'));
/** Modules and orchestration: both must keep unscoped access in *.system.ts files. */
const scopedFiles = [...moduleFiles, ...tsFiles(join(ROOT, 'src/pipeline'))];

describe('architecture rules', () => {
  it('modules import no HTTP, queue or worker code', () => {
    const banned = /^(fastify|bullmq|ioredis)$|\/(api|queues|workers)\//;
    const offenders = moduleFiles.flatMap((f) =>
      imports(f).filter((i) => banned.test(i)).map((i) => `${relative(ROOT, f)} → ${i}`),
    );
    expect(offenders).toEqual([]);
  });

  it('only *.system.ts module files use the unscoped db client', () => {
    const offenders = scopedFiles
      .filter((f) => !f.endsWith('.system.ts'))
      .flatMap((f) => imports(f).filter((i) => /\/db\/client(\.js)?$/.test(i)).map((i) => `${relative(ROOT, f)} → ${i}`));
    expect(offenders).toEqual([]);
  });

  it('only *.system.ts module files take the unscoped PrismaClient', () => {
    const offenders = scopedFiles
      .filter((f) => !f.endsWith('.system.ts'))
      .filter((f) => /\bPrismaClient\b/.test(readFileSync(f, 'utf8')))
      .map((f) => relative(ROOT, f));
    expect(offenders).toEqual([]);
  });

  it('only *.system.ts module files use raw SQL, which the tenant scope does not cover', () => {
    const offenders = scopedFiles
      .filter((f) => !f.endsWith('.system.ts'))
      .filter((f) => /\$(queryRaw|executeRaw)(Unsafe)?\b/.test(readFileSync(f, 'utf8')))
      .map((f) => relative(ROOT, f));
    expect(offenders).toEqual([]);
  });

  it('adapters do not depend on modules', () => {
    const offenders = tsFiles(join(ROOT, 'src/adapters')).flatMap((f) =>
      imports(f).filter((i) => /\/modules\//.test(i)).map((i) => `${relative(ROOT, f)} → ${i}`),
    );
    expect(offenders).toEqual([]);
  });
});
