import { existsSync } from 'node:fs';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Logger } from '../logger.js';
import { ComposeRunner, dockerConfigFor, type RegistryAuth } from './compose.js';

const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as Logger;
const GHCR: RegistryAuth = { host: 'ghcr.io', username: 'mateof', secret: 'ghp_secreto' };

describe('credenciales de registry para Docker Compose', () => {
  let dir: string;

  async function fakeDocker(exitCode = 0): Promise<string> {
    const bin = join(dir, 'docker');
    await writeFile(
      bin,
      [
        '#!/bin/sh',
        `echo "$DOCKER_CONFIG" > "${dir}/seen-dir"`,
        `if [ -n "$DOCKER_CONFIG" ]; then cp "$DOCKER_CONFIG/config.json" "${dir}/seen-config.json"; stat -c '%a' "$DOCKER_CONFIG/config.json" 2>/dev/null > "${dir}/seen-mode" || stat -f '%Lp' "$DOCKER_CONFIG/config.json" > "${dir}/seen-mode"; fi`,
        `exit ${exitCode}`,
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    return bin;
  }

  const target = () => ({ projectName: 'pupitre', workingDir: dir, configFiles: [join(dir, 'compose.yml')] });

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), 'cu-auth-')));
    await writeFile(join(dir, 'compose.yml'), 'services:\n  app:\n    image: ghcr.io/mateof/pupitre:latest\n');
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('el pull de compose recibe las credenciales guardadas en una configuracion temporal que solo puede leer su usuario', async () => {
    const runner = new ComposeRunner(await fakeDocker(), [dir], 10_000, 'unix:///nada.sock', log, () => [GHCR]);
    await runner.pull(target(), { scope: 'service', serviceName: 'app' });
    const config = JSON.parse(await readFile(join(dir, 'seen-config.json'), 'utf8'));
    expect(config).toEqual({ auths: { 'ghcr.io': { auth: Buffer.from('mateof:ghp_secreto').toString('base64') } } });
    expect((await readFile(join(dir, 'seen-mode'), 'utf8')).trim()).toBe('600');
  });

  it('borra la configuracion temporal al terminar', async () => {
    const runner = new ComposeRunner(await fakeDocker(), [dir], 10_000, 'unix:///nada.sock', log, () => [GHCR]);
    await runner.pull(target(), { scope: 'service', serviceName: 'app' });
    const used = (await readFile(join(dir, 'seen-dir'), 'utf8')).trim();
    expect(used).not.toBe('');
    expect(existsSync(used)).toBe(false);
  });

  it('la borra tambien cuando compose falla, para no dejar el token en disco', async () => {
    const runner = new ComposeRunner(await fakeDocker(1), [dir], 10_000, 'unix:///nada.sock', log, () => [GHCR]);
    await expect(runner.pull(target(), { scope: 'service', serviceName: 'app' })).rejects.toThrow();
    const used = (await readFile(join(dir, 'seen-dir'), 'utf8')).trim();
    expect(existsSync(used)).toBe(false);
  });

  it('una variable DOCKER_CONFIG del usuario no puede desviar las credenciales', async () => {
    const runner = new ComposeRunner(await fakeDocker(), [dir], 10_000, 'unix:///nada.sock', log, () => [GHCR]);
    await runner
      .up(target(), { scope: 'service', serviceName: 'app', launch: { profiles: [], env: { DOCKER_CONFIG: '/tmp/otra' } } } as never)
      .catch(() => undefined);
    const used = (await readFile(join(dir, 'seen-dir'), 'utf8')).trim();
    expect(used).not.toBe('/tmp/otra');
  });

  it('sin credenciales guardadas no crea ninguna configuracion', async () => {
    const runner = new ComposeRunner(await fakeDocker(), [dir], 10_000, 'unix:///nada.sock', log);
    await runner.pull(target(), { scope: 'service', serviceName: 'app' });
    expect((await readFile(join(dir, 'seen-dir'), 'utf8')).trim()).toBe('');
  });

  it('Docker Hub se guarda con la clave que espera el CLI de Docker', () => {
    const config = dockerConfigFor([{ host: 'registry-1.docker.io', username: 'yo', secret: 'dckr' }]);
    expect(Object.keys(config.auths)).toEqual(['https://index.docker.io/v1/']);
  });

  it('ignora entradas sin secreto', () => {
    expect(dockerConfigFor([{ host: 'ghcr.io', username: 'yo', secret: '' }])).toEqual({ auths: {} });
  });
});
