import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { validateFilePath, warnIfPrivateUrl } from '../security.js';
import path from 'path';
import os from 'os';

// ─── validateFilePath ───────────────────────────────────────────────────────

describe('validateFilePath', () => {
  it('resolves a relative path to absolute', () => {
    const result = validateFilePath('foo/bar.json');
    expect(path.isAbsolute(result)).toBe(true);
  });

  it('collapses .. sequences (path traversal attempt)', () => {
    const home = os.homedir();
    const result = validateFilePath(`${home}/foo/../bar.json`);
    expect(result).toBe(path.join(home, 'bar.json'));
  });

  it('returns the resolved path when valid', () => {
    const home = os.homedir();
    const result = validateFilePath(`${home}/documents/output.json`);
    expect(result).toBe(path.join(home, 'documents', 'output.json'));
  });

  it('throws for empty string', () => {
    expect(() => validateFilePath('')).toThrow('non-empty string');
  });

  // ── Blocked system directories ──────────────────────────────────────────

  it('throws for /etc/passwd', () => {
    expect(() => validateFilePath('/etc/passwd')).toThrow('restricted system directory');
  });

  it('throws for /etc itself', () => {
    expect(() => validateFilePath('/etc')).toThrow('restricted system directory');
  });

  it('throws for /proc/self/environ', () => {
    expect(() => validateFilePath('/proc/self/environ')).toThrow('restricted system directory');
  });

  it('throws for /sys/kernel/kexec_loaded', () => {
    expect(() => validateFilePath('/sys/kernel/kexec_loaded')).toThrow(
      'restricted system directory',
    );
  });

  it('throws for /dev/null', () => {
    expect(() => validateFilePath('/dev/null')).toThrow('restricted system directory');
  });

  it('throws for /boot/grub/grub.cfg', () => {
    expect(() => validateFilePath('/boot/grub/grub.cfg')).toThrow('restricted system directory');
  });

  it('throws for /run/secrets/token', () => {
    expect(() => validateFilePath('/run/secrets/token')).toThrow('restricted system directory');
  });

  it('throws for /var/run/docker.sock', () => {
    expect(() => validateFilePath('/var/run/docker.sock')).toThrow('restricted system directory');
  });

  it('does not throw for /home/user/file.json', () => {
    const home = os.homedir();
    expect(() => validateFilePath(`${home}/file.json`)).not.toThrow();
  });

  it('does not throw for /tmp/output.json', () => {
    expect(() => validateFilePath('/tmp/output.json')).not.toThrow();
  });

  // ── allowedBase confinement ─────────────────────────────────────────────

  it('allows a path inside the allowed base', () => {
    const home = os.homedir();
    const base = path.join(home, 'projects');
    const result = validateFilePath(path.join(base, 'report.json'), base);
    expect(result).toBe(path.join(base, 'report.json'));
  });

  it('throws when path escapes the allowed base', () => {
    const home = os.homedir();
    const base = path.join(home, 'projects');
    expect(() => validateFilePath(path.join(home, 'other', 'file.json'), base)).toThrow(
      'outside the allowed directory',
    );
  });

  it('throws when path traversal escapes the allowed base', () => {
    const home = os.homedir();
    const base = path.join(home, 'projects');
    expect(() => validateFilePath(path.join(base, '..', '..', 'etc', 'passwd'), base)).toThrow();
  });

  it('allows path that exactly equals the allowed base', () => {
    const home = os.homedir();
    const base = path.join(home, 'projects');
    // The base directory itself should be allowed
    expect(() => validateFilePath(base, base)).not.toThrow();
  });
});

// ─── warnIfPrivateUrl ───────────────────────────────────────────────────────

describe('warnIfPrivateUrl', () => {
  let stderrSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    stderrSpy.mockRestore();
  });

  // ── Should warn ──────────────────────────────────────────────────────────

  it('warns for http://localhost/api', () => {
    warnIfPrivateUrl('http://localhost/api');
    expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining('localhost'));
  });

  it('warns for http://127.0.0.1:3000/resource', () => {
    warnIfPrivateUrl('http://127.0.0.1:3000/resource');
    expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining('127.0.0.1'));
  });

  it('warns for http://10.0.0.1/internal', () => {
    warnIfPrivateUrl('http://10.0.0.1/internal');
    expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining('[SECURITY WARNING]'));
  });

  it('warns for http://172.16.0.1/', () => {
    warnIfPrivateUrl('http://172.16.0.1/');
    expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining('[SECURITY WARNING]'));
  });

  it('warns for http://172.31.255.255/', () => {
    warnIfPrivateUrl('http://172.31.255.255/');
    expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining('[SECURITY WARNING]'));
  });

  it('does NOT warn for http://172.15.0.1/ (not in private range)', () => {
    warnIfPrivateUrl('http://172.15.0.1/');
    expect(stderrSpy).not.toHaveBeenCalled();
  });

  it('does NOT warn for http://172.32.0.1/ (not in private range)', () => {
    warnIfPrivateUrl('http://172.32.0.1/');
    expect(stderrSpy).not.toHaveBeenCalled();
  });

  it('warns for http://192.168.1.100/admin', () => {
    warnIfPrivateUrl('http://192.168.1.100/admin');
    expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining('[SECURITY WARNING]'));
  });

  it('warns for cloud metadata: http://169.254.169.254/latest/meta-data/', () => {
    warnIfPrivateUrl('http://169.254.169.254/latest/meta-data/');
    expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining('169.254.169.254'));
  });

  it('warns for http://metadata.google.internal/', () => {
    warnIfPrivateUrl('http://metadata.google.internal/');
    expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining('metadata.google.internal'));
  });

  it('warns for http://0.0.0.0/', () => {
    warnIfPrivateUrl('http://0.0.0.0/');
    expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining('[SECURITY WARNING]'));
  });

  // ── Should NOT warn ──────────────────────────────────────────────────────

  it('does not warn for https://api.example.com/users', () => {
    warnIfPrivateUrl('https://api.example.com/users');
    expect(stderrSpy).not.toHaveBeenCalled();
  });

  it('does not warn for https://8.8.8.8/resolve', () => {
    warnIfPrivateUrl('https://8.8.8.8/resolve');
    expect(stderrSpy).not.toHaveBeenCalled();
  });

  it('does not warn for https://github.com', () => {
    warnIfPrivateUrl('https://github.com');
    expect(stderrSpy).not.toHaveBeenCalled();
  });

  // ── Edge cases ───────────────────────────────────────────────────────────

  it('does not throw for an unparseable URL', () => {
    expect(() => warnIfPrivateUrl('not-a-url')).not.toThrow();
    expect(stderrSpy).not.toHaveBeenCalled();
  });

  it('does not throw for an empty string', () => {
    expect(() => warnIfPrivateUrl('')).not.toThrow();
  });

  it('includes the full URL in the warning message', () => {
    const url = 'http://10.1.2.3/secret';
    warnIfPrivateUrl(url);
    expect(stderrSpy).toHaveBeenCalledWith(expect.stringContaining(url));
  });
});
