import { describe, expect, it } from 'vitest';
import { posix, win32 } from 'node:path';
import {
  PiLaunchError,
  resolvePiLaunch,
  type PiLaunchFs,
} from '../../../src/agent/pi/launch.js';

function fakeFs(files: Record<string, string>, nonExecutable: string[] = []): PiLaunchFs {
  const byLower = new Map(Object.entries(files).map(([key, value]) => [key.toLowerCase(), value]));
  const nonExec = new Set(nonExecutable.map((key) => key.toLowerCase()));
  const lookup = (path: string) => byLower.get(path.toLowerCase());
  return {
    exists: (path) => lookup(path) !== undefined,
    isFile: (path) => lookup(path) !== undefined,
    isExecutable: (path) => lookup(path) !== undefined && !nonExec.has(path.toLowerCase()),
    readFile: (path) => {
      const content = lookup(path);
      if (content === undefined) throw new Error('ENOENT: ' + path);
      return content;
    },
  };
}

const NPM_DIR = 'C:\\Users\\me\\AppData\\Roaming\\npm';
const CLI = win32.join(NPM_DIR, 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'bundle', 'cli.js');

function windowsShimFiles(shimName: string, shimContent: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    [win32.join(NPM_DIR, shimName)]: shimContent,
    [CLI]: '',
    ...extra,
  };
}

const CMD_SHIM = [
  '@ECHO off',
  'GOTO start',
  ':find_dp0',
  'SET dp0=%~dp0',
  'EXIT /b',
  ':start',
  'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\bundle\\cli.js" %*',
].join('\r\n');

const SH_SHIM = [
  '#!/bin/sh',
  'basedir=$(dirname "$(echo "$0" | sed -e \'s,\\\\,/,g\')")',
  'exec "$basedir/node"  "$basedir/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js" "$@"',
].join('\n');

const PS1_SHIM = [
  '#!/usr/bin/env pwsh',
  '$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent',
  '$exe=".exe"',
  'if (Test-Path "$basedir/node$exe") {',
  '  & "$basedir/node$exe"  "$basedir/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js" $args',
  '}',
].join('\r\n');

describe('resolvePiLaunch on Windows', () => {
  it('resolves a .cmd shim to node + the embedded cli.js', () => {
    const launch = resolvePiLaunch({
      binary: win32.join(NPM_DIR, 'pi.cmd'),
      platform: 'win32',
      execPath: 'C:\\Program Files\\nodejs\\node.exe',
      path: win32,
      fs: fakeFs(windowsShimFiles('pi.cmd', CMD_SHIM)),
    });
    expect(launch).toEqual({
      command: 'C:\\Program Files\\nodejs\\node.exe',
      argsPrefix: [CLI],
      resolvedPath: CLI,
      via: 'node-script',
    });
  });

  it('resolves an extensionless sh shim with $basedir', () => {
    const launch = resolvePiLaunch({
      binary: win32.join(NPM_DIR, 'pi'),
      platform: 'win32',
      execPath: 'C:\\node\\node.exe',
      path: win32,
      fs: fakeFs(windowsShimFiles('pi', SH_SHIM)),
    });
    expect(launch.command).toBe('C:\\node\\node.exe');
    expect(launch.argsPrefix).toEqual([CLI]);
    expect(launch.resolvedPath).toBe(CLI);
  });

  it('resolves a .ps1 shim with $basedir and $($PSScriptRoot)', () => {
    const ps1 = PS1_SHIM.replace('"$basedir/node_modules', '"$($PSScriptRoot)/node_modules');
    const launch = resolvePiLaunch({
      binary: win32.join(NPM_DIR, 'pi.ps1'),
      platform: 'win32',
      execPath: 'C:\\node\\node.exe',
      path: win32,
      fs: fakeFs(windowsShimFiles('pi.ps1', ps1)),
    });
    expect(launch.argsPrefix).toEqual([CLI]);
    expect(launch.via).toBe('node-script');
  });

  it('strips a UTF-8 BOM and handles paths with spaces', () => {
    const spacedDir = 'C:\\Program Files\\node npm';
    const spacedCli = win32.join(spacedDir, 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'bundle', 'cli.js');
    const shim = '\uFEFF@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\bundle\\cli.js" %*';
    const launch = resolvePiLaunch({
      binary: win32.join(spacedDir, 'pi.cmd'),
      platform: 'win32',
      execPath: 'C:\\node\\node.exe',
      path: win32,
      fs: fakeFs({
        [win32.join(spacedDir, 'pi.cmd')]: shim,
        [spacedCli]: '',
      }),
    });
    expect(launch.argsPrefix).toEqual([spacedCli]);
  });

  it('resolves a fake .CMD that points at an .mjs script', () => {
    const dir = 'C:\\tmp dir\\pi fake';
    const script = win32.join(dir, 'fake cli.mjs');
    const launch = resolvePiLaunch({
      binary: win32.join(dir, 'pi.CMD'),
      platform: 'win32',
      execPath: 'C:\\node\\node.exe',
      path: win32,
      fs: fakeFs({
        [win32.join(dir, 'pi.CMD')]: '"C:\\node\\node.exe" "' + script + '" %*',
        [script]: '',
      }),
    });
    expect(launch).toEqual({
      command: 'C:\\node\\node.exe',
      argsPrefix: [script],
      resolvedPath: script,
      via: 'node-script',
    });
  });

  it('prefers the candidate whose basename is cli.js or that lives under pi-coding-agent', () => {
    const dir = 'C:\\npm2';
    const other = win32.join(dir, 'other.js');
    const cli = win32.join(dir, 'node_modules', 'pi-coding-agent', 'cli.js');
    const launch = resolvePiLaunch({
      binary: win32.join(dir, 'pi.cmd'),
      platform: 'win32',
      execPath: 'C:\\node\\node.exe',
      path: win32,
      fs: fakeFs({
        [win32.join(dir, 'pi.cmd')]: '"' + other + '" "' + cli + '" %*',
        [other]: '',
        [cli]: '',
      }),
    });
    expect(launch.argsPrefix).toEqual([cli]);
  });

  it('runs .exe directly', () => {
    const exe = 'C:\\tools\\pi.exe';
    const launch = resolvePiLaunch({
      binary: exe,
      platform: 'win32',
      execPath: 'C:\\node\\node.exe',
      path: win32,
      fs: fakeFs({ [exe]: '' }),
    });
    expect(launch).toEqual({
      command: exe,
      argsPrefix: [],
      resolvedPath: exe,
      via: 'direct-exe',
    });
  });

  it('searches PATH with PATHEXT for a bare pi and resolves the shim', () => {
    const fakeFsMap = windowsShimFiles('pi.cmd', CMD_SHIM);
    const launch = resolvePiLaunch({
      binary: 'pi',
      platform: 'win32',
      execPath: 'C:\\node\\node.exe',
      env: {
        PATH: 'C:\\missing;' + NPM_DIR,
        PATHEXT: '.EXE;.CMD',
      },
      path: win32,
      fs: fakeFs(fakeFsMap),
    });
    expect(launch.via).toBe('node-script');
    expect(launch.argsPrefix).toEqual([CLI]);
  });

  it('fails with agent-binary-not-found when no candidate exists', () => {
    expect(() => resolvePiLaunch({
      binary: 'pi',
      platform: 'win32',
      execPath: 'C:\\node\\node.exe',
      env: { PATH: 'C:\\empty', PATHEXT: '.EXE;.CMD' },
      path: win32,
      fs: fakeFs({}),
    })).toThrowError(PiLaunchError);
    try {
      resolvePiLaunch({
        binary: 'pi',
        platform: 'win32',
        env: { PATH: 'C:\\empty', PATHEXT: '.EXE;.CMD' },
        path: win32,
        fs: fakeFs({}),
      });
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(PiLaunchError);
      expect((err as PiLaunchError).code).toBe('agent-binary-not-found');
    }
  });

  it('rejects a shim with no resolvable JS entry instead of spawning the shim', () => {
    const shim = win32.join(NPM_DIR, 'pi.cmd');
    let caught: unknown;
    try {
      resolvePiLaunch({
        binary: shim,
        platform: 'win32',
        execPath: 'C:\\node\\node.exe',
        path: win32,
        fs: fakeFs({ [shim]: '@echo off\r\necho hello %*\r\n' }),
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(PiLaunchError);
    const error = caught as PiLaunchError;
    expect(error.code).toBe('agent-binary-launcher-unsupported');
    expect(error.detail).toContain(shim);
    expect(error.detail).toMatch(/cli\.js/);
    expect(error.message).toMatch(/cli\.js|launcher/i);
  });

  it('skips candidates with unresolved variables or missing files', () => {
    const dir = 'C:\\npm3';
    const shim = win32.join(dir, 'pi.cmd');
    const stale = win32.join(dir, 'gone.js');
    const cli = win32.join(dir, 'node_modules', 'pi-coding-agent', 'cli.js');
    const launch = resolvePiLaunch({
      binary: shim,
      platform: 'win32',
      execPath: 'C:\\node\\node.exe',
      path: win32,
      fs: fakeFs({
        [shim]: '"%UNKNOWN%\\cli.js" "' + stale + '" "' + cli + '" %*',
        [cli]: '',
      }),
    });
    expect(launch.argsPrefix).toEqual([cli]);
  });

  it('falls through a bad PATH shim to a later working one and prefers launcher-unsupported when none work', () => {
    const dirA = 'C:\\pathA';
    const dirB = 'C:\\pathB';
    const bad = win32.join(dirA, 'pi.cmd');
    const good = win32.join(dirB, 'pi.cmd');
    const goodCli = windowsCliFor(dirB);
    const goodContent = goodShimFor(goodCli);
    const launch = resolvePiLaunch({
      binary: 'pi',
      platform: 'win32',
      execPath: 'C:\\node\\node.exe',
      env: { PATH: dirA + ';' + dirB, PATHEXT: '.CMD' },
      path: win32,
      fs: fakeFs({
        [bad]: '@echo off\r\n',
        [good]: goodContent,
        [goodCli]: '',
      }),
    });
    expect(launch.argsPrefix).toEqual([goodCli]);

    try {
      resolvePiLaunch({
        binary: 'pi',
        platform: 'win32',
        execPath: 'C:\\node\\node.exe',
        env: { PATH: dirA, PATHEXT: '.CMD' },
        path: win32,
        fs: fakeFs({ [bad]: '@echo off\r\n' }),
      });
      throw new Error('expected throw');
    } catch (err) {
      expect((err as PiLaunchError).code).toBe('agent-binary-launcher-unsupported');
    }
  });
});

function windowsCliFor(dir: string): string {
  return win32.join(dir, 'node_modules', 'pi-coding-agent', 'cli.js');
}

function goodShimFor(cli: string): string {
  return '"%_prog%" "' + cli + '" %*';
}

describe('resolvePiLaunch on POSIX and direct scripts', () => {
  it('runs a non-executable .js/.mjs/.cjs path with the bridge node executable', () => {
    for (const script of ['/opt/pi/cli.js', '/opt/pi/cli.mjs', '/opt/pi/cli.cjs']) {
      const launch = resolvePiLaunch({
        binary: script,
        platform: 'linux',
        execPath: '/usr/bin/node',
        path: posix,
        fs: fakeFs({ [script]: '' }, [script]),
      });
      expect(launch).toEqual({
        command: '/usr/bin/node',
        argsPrefix: [script],
        resolvedPath: script,
        via: 'node-script',
      });
    }
  });

  it('runs a POSIX bare pi from PATH directly without parsing the file', () => {
    const launch = resolvePiLaunch({
      binary: 'pi',
      platform: 'darwin',
      execPath: '/usr/bin/node',
      env: { PATH: '/opt/empty:/usr/local/bin' },
      path: posix,
      fs: fakeFs({ '/usr/local/bin/pi': '#!/bin/sh\nexec node /opt/pi/cli.js "$@"\n' }),
    });
    expect(launch).toEqual({
      command: '/usr/local/bin/pi',
      argsPrefix: [],
      resolvedPath: '/usr/local/bin/pi',
      via: 'direct-exe',
    });
  });

  it('skips a non-executable POSIX pi earlier on PATH and uses a later working installation', () => {
    const launch = resolvePiLaunch({
      binary: 'pi',
      platform: 'linux',
      execPath: '/usr/bin/node',
      env: { PATH: '/opt/nonexec:/usr/local/bin' },
      path: posix,
      fs: fakeFs({
        '/opt/nonexec/pi': '#!/bin/sh\nexec node /opt/pi/cli.js "$@"\n',
        '/usr/local/bin/pi': '#!/bin/sh\nexec node /opt/pi/cli.js "$@"\n',
      }, ['/opt/nonexec/pi']),
    });
    expect(launch).toEqual({
      command: '/usr/local/bin/pi',
      argsPrefix: [],
      resolvedPath: '/usr/local/bin/pi',
      via: 'direct-exe',
    });
  });

  it('reports agent-binary-not-executable when POSIX pi files exist but none is executable', () => {
    let caught: unknown;
    try {
      resolvePiLaunch({
        binary: 'pi',
        platform: 'linux',
        execPath: '/usr/bin/node',
        env: { PATH: '/opt/nonexec' },
        path: posix,
        fs: fakeFs({ '/opt/nonexec/pi': '#!/bin/sh\nexec node /opt/pi/cli.js "$@"\n' }, ['/opt/nonexec/pi']),
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(PiLaunchError);
    const error = caught as PiLaunchError;
    expect(error.code).toBe('agent-binary-not-executable');
    expect(error.message).toContain('/opt/nonexec/pi');
    expect(error.detail).toContain('/opt/nonexec/pi');
    expect(error.detail).toMatch(/chmod|执行权限/);
  });

  it('resolves a relative explicit path against cwd', () => {
    const launch = resolvePiLaunch({
      binary: './bin/cli.mjs',
      platform: 'linux',
      execPath: '/usr/bin/node',
      cwd: '/repo',
      path: posix,
      fs: fakeFs({ '/repo/bin/cli.mjs': '' }),
    });
    expect(launch.argsPrefix).toEqual(['/repo/bin/cli.mjs']);
  });

  it('reports agent-binary-not-found on POSIX when PATH has no pi', () => {
    try {
      resolvePiLaunch({
        binary: 'pi',
        platform: 'linux',
        env: { PATH: '/usr/local/bin' },
        path: posix,
        fs: fakeFs({}),
      });
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(PiLaunchError);
      expect((err as PiLaunchError).code).toBe('agent-binary-not-found');
    }
  });
});
