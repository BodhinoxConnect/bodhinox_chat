import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// The images run `prisma generate` before the full source is copied, so every local file that
// prisma.config.ts imports must be copied first. CI builds both images on pull requests; this fails faster.
const imports = (file: string) =>
  [...readFileSync(file, 'utf8').matchAll(/(?:from|import)\s+["'](\.{1,2}\/[^"']+|@\/[^"']+)["']/g)].map((m) => m[1]);

describe('Docker images can load prisma.config.ts', () => {
  const files = imports('prisma.config.ts').map((path) => `${path.replace(/^\.\//, '')}.ts`);

  it.each(['Dockerfile', 'Dockerfile.worker'])('%s copies what it imports before npm ci', (dockerfile) => {
    const beforeInstall = readFileSync(dockerfile, 'utf8').split('RUN npm ci')[0];
    expect(files).toContain('src/lib/runtime/app-env.ts');
    for (const file of files) expect(beforeInstall).toContain(`COPY ${file} ./${file}`);
  });

  // Without it `activate` would refuse every customer's phone line on the worker (src/lib/voice/terms-text.ts).
  it('the worker image has the legal texts', () => {
    expect(readFileSync('Dockerfile.worker', 'utf8')).toContain('COPY --chown=node:node content/legal ./content/legal');
  });

  it('the imported files import nothing local themselves', () => {
    for (const file of files) expect(imports(file)).toEqual([]);
  });
});
