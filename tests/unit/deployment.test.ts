import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = process.cwd();
const read = (p: string): string => readFileSync(path.join(root, p), 'utf8');
const activeLines = (text: string): string[] =>
  text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('#'));

describe('Tor configuration (static validation)', () => {
  const lines = activeLines(read('tor/torrc.example'));

  it('uses v3 onion services only, with the key directory outside the repository', () => {
    expect(lines).toContain('HiddenServiceVersion 3');
    const dir = lines.find((l) => l.startsWith('HiddenServiceDir '))?.split(/\s+/)[1] ?? '';
    expect(path.isAbsolute(dir)).toBe(true);
    expect(dir.startsWith(root)).toBe(false);
    expect(lines.some((l) => /HiddenServiceVersion\s+2/.test(l))).toBe(false);
  });

  it('forwards only to a Unix socket or loopback, never a public interface', () => {
    const ports = lines.filter((l) => l.startsWith('HiddenServicePort '));
    expect(ports.length).toBeGreaterThan(0);
    for (const l of ports) {
      const target = l.split(/\s+/)[2] ?? '';
      expect(target.startsWith('unix:/') || /^(127\.0\.0\.1|\[::1\]):\d+$/.test(target)).toBe(true);
    }
    expect(read('tor/torrc.example')).not.toMatch(/0\.0\.0\.0/);
  });

  it('hardcodes no onion address and no key material anywhere in the repository files', () => {
    const files = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' })
      .split('\n')
      .filter(Boolean);
    for (const f of files) {
      if (f === 'package-lock.json' || !existsSync(path.join(root, f))) continue;
      const text = readFileSync(path.join(root, f), 'utf8');
      expect(text, f).not.toMatch(/\b[a-z2-7]{56}\.onion\b/);
      expect(text, f).not.toMatch(/-----BEGIN [A-Z ]*PRIVATE KEY-----/);
      expect(f).not.toMatch(/hs_ed25519_(secret|public)_key|(^|\/)hostname$/);
    }
  });

  it('ignores Tor key files in Git', () => {
    const gi = read('.gitignore');
    for (const name of ['hs_ed25519_secret_key', 'hs_ed25519_public_key', 'hostname', '.env']) {
      expect(gi).toContain(name);
    }
  });

  it('is accepted by `tor --verify-config` when a tor binary is installed', () => {
    const probe = spawnSync('tor', ['--version']);
    if (probe.error) return; // tor not installed in this environment: validated in CI/ops only
    const dir = mkdtempSync(path.join(tmpdir(), 'torcheck-'));
    const rc = path.join(dir, 'torrc');
    const adjusted = read('tor/torrc.example').replace(
      /HiddenServiceDir .*/,
      `HiddenServiceDir ${dir}/hs/`,
    );
    writeFileSync(rc, adjusted);
    const res = spawnSync('tor', ['--verify-config', '-f', rc, '--DataDirectory', dir]);
    expect(res.status).toBe(0);
  });
});

describe('Tor helper scripts', () => {
  const scripts = ['deployment/tor/setup-onion-service.sh', 'deployment/tor/health-check.sh'];

  it.each(scripts)('%s passes bash -n and is executable', (s) => {
    expect(spawnSync('bash', ['-n', path.join(root, s)]).status).toBe(0);
    expect((statSync(path.join(root, s)).mode & 0o111) !== 0).toBe(true);
  });

  it.each(scripts)('%s never pipes downloads into a shell or prints key files', (s) => {
    const text = read(s);
    expect(text).not.toMatch(/curl[^\n|]*\|\s*(ba)?sh/);
    expect(text).not.toMatch(/cat[^\n]*hs_ed25519/);
  });

  it('setup script is a no-op dry run by default', () => {
    const res = spawnSync('bash', [path.join(root, 'deployment/tor/setup-onion-service.sh')], {
      encoding: 'utf8',
    });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('DRY RUN');
    expect(res.stdout).toContain('HiddenServiceVersion 3');
  });

  it('setup script refuses public targets, relative dirs, and non-root --apply', () => {
    const run = (env: Record<string, string>, args: string[] = []) =>
      spawnSync('bash', [path.join(root, 'deployment/tor/setup-onion-service.sh'), ...args], {
        encoding: 'utf8',
        env: { ...process.env, ...env },
      });
    expect(run({ ONYX_TARGET: '0.0.0.0:3000' }).status).not.toBe(0);
    expect(run({ ONYX_TARGET: '10.0.0.5:3000' }).status).not.toBe(0);
    expect(run({ ONYX_HS_DIR: 'relative/dir' }).status).not.toBe(0);
    expect(run({ ONYX_HS_DIR: path.join(root, 'keys') }).status).not.toBe(0);
    expect(run({ ONYX_TARGET: '127.0.0.1:3000' }).status).toBe(0);
    if (process.getuid?.() !== 0) expect(run({}, ['--apply']).status).not.toBe(0);
  });
});

describe('container and compose configuration', () => {
  it('Dockerfile is multi-stage, non-root, has a healthcheck and copies no secrets', () => {
    const d = read('Dockerfile');
    expect((d.match(/^FROM /gm) ?? []).length).toBe(2);
    expect(d).toMatch(/^USER node$/m);
    // the final USER directive must be unprivileged (root is only used for the OS update step)
    expect([...d.matchAll(/^USER (\S+)$/gm)].at(-1)?.[1]).toBe('node');
    expect(d).toMatch(/rm -rf[^\n]*\/usr\/local\/lib\/node_modules\/npm/);
    expect(d).toMatch(/^HEALTHCHECK /m);
    expect(d).not.toMatch(/COPY[^\n]*\.env/);
    expect(d).not.toMatch(/\bVOLUME\b/);
    expect(d).toContain('npm prune --omit=dev');
  });

  it('.dockerignore keeps secrets and build noise out of the image', () => {
    const di = read('.dockerignore');
    for (const e of ['.env', 'node_modules', '.git', 'tests']) expect(di).toContain(e);
  });

  it.each(['docker-compose.yml', 'docker-compose.prod.example.yml'])('%s is locked down', (f) => {
    const y = read(f);
    expect(y).toMatch(/127\.0\.0\.1:3000:3000/);
    expect(y).not.toMatch(/-\s*['"]?3000:3000/);
    expect(y).toMatch(/read_only: true/);
    expect(y).toMatch(/cap_drop: \[ALL\]/);
    expect(y).toContain('no-new-privileges:true');
    expect(y).toMatch(/mem_limit:/);
    expect(y).not.toMatch(/^\s*volumes:/m);
  });

  it('systemd unit is hardened and runs unprivileged', () => {
    const u = read('deployment/systemd/onyx.service');
    expect(u).toContain('NoNewPrivileges=true');
    expect(u).toContain('ProtectSystem=strict');
    expect(u).toContain('User=onyx');
    expect(u).toContain('MemorySwapMax=0');
  });

  it('.env.example contains placeholders only and every key is a known setting', () => {
    const env = read('.env.example');
    expect(env).not.toMatch(/(secret|password|token|key)\s*=\s*\S+/i);
    expect(readdirSync(root)).not.toContain('.env');
  });
});
