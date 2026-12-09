import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

let sharedBuildDir = '';
let notifierMod;

test.before(async () => {
  sharedBuildDir = fs.mkdtempSync(path.join(__dirname, '.tmp-notifier-build-'));
  const outfile = path.join(sharedBuildDir, 'notifier.mjs');
  esbuild.buildSync({
    entryPoints: [path.join(repoRoot, 'src/server/colab/notifier.ts')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    packages: 'external',
    outfile,
  });
  notifierMod = await import(pathToFileURL(outfile).href);
});

test.after(() => {
  if (sharedBuildDir) {
    fs.rmSync(sharedBuildDir, { recursive: true, force: true });
  }
});

test('buildPleasantChimeWavBuffer builds and caches valid 16kHz mono 16-bit PCM WAV', () => {
  const wav = notifierMod.buildPleasantChimeWavBuffer();
  const wavAgain = notifierMod.buildPleasantChimeWavBuffer();
  assert.equal(wav, wavAgain, 'should return cached Buffer instance');

  assert.equal(wav.length, 44 + 5760 * 2);
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wav.readUInt32LE(4), 36 + 11520);
  assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
  assert.equal(wav.toString('ascii', 12, 16), 'fmt ');
  assert.equal(wav.readUInt32LE(16), 16);
  assert.equal(wav.readUInt16LE(20), 1); // PCM
  assert.equal(wav.readUInt16LE(22), 1); // mono
  assert.equal(wav.readUInt32LE(24), 16000); // sample rate
  assert.equal(wav.readUInt32LE(28), 32000); // byte rate
  assert.equal(wav.readUInt16LE(32), 2); // block align
  assert.equal(wav.readUInt16LE(34), 16); // bits per sample
  assert.equal(wav.toString('ascii', 36, 40), 'data');
  assert.equal(wav.readUInt32LE(40), 11520);

  let seg1MaxAbs = 0;
  let seg2MaxAbs = 0;
  for (let i = 0; i < 5760; i += 1) {
    const sample = wav.readInt16LE(44 + i * 2);
    assert.ok(sample >= -32768 && sample <= 32767);
    const abs = Math.abs(sample);
    if (i < 2400) {
      if (abs > seg1MaxAbs) seg1MaxAbs = abs;
    } else {
      if (abs > seg2MaxAbs) seg2MaxAbs = abs;
    }
  }
  assert.ok(seg1MaxAbs > 1000 && seg1MaxAbs < 15000, `unexpected seg1 peak ${seg1MaxAbs}`);
  assert.ok(seg2MaxAbs > 1000 && seg2MaxAbs < 15000, `unexpected seg2 peak ${seg2MaxAbs}`);
});

test('sanitizeNotifyText scrubs secrets, strips control chars, collapses whitespace, and bounds maxLen', () => {
  const hfDummy = `hf_${'Abc1234567890'}`;
  const raw =
    `  Colab\x00\x07\x1B\tReady\r\n` +
    `via https://alice:s3cr3t@proxy.example.com:8080 ` +
    `Bearer superSecretTokenValue123 ${hfDummy} ` +
    `$(calc) 'quoted' "<text>x</text>"  `;

  const sanitized = notifierMod.sanitizeNotifyText(raw, 220);
  assert.ok(!sanitized.includes('alice:s3cr3t'));
  assert.ok(!sanitized.includes('superSecretTokenValue123'));
  assert.ok(!sanitized.includes(hfDummy));
  assert.ok(sanitized.includes('https://***@proxy.example.com:8080'));
  assert.ok(sanitized.includes('Bearer ***'));
  assert.ok(sanitized.includes('hf_***'));
  assert.ok(!/[\x00-\x1F\x7F]/.test(sanitized));
  assert.ok(!/\s{2,}/.test(sanitized));
  assert.ok(sanitized.includes("$(calc) 'quoted' \"<text>x</text>\""));

  const longInput = 'A'.repeat(300);
  assert.equal(notifierMod.sanitizeNotifyText(longInput, 80).length, 80);
  assert.equal(notifierMod.sanitizeNotifyText(longInput, 220).length, 220);
  assert.equal(notifierMod.sanitizeNotifyText(longInput, 0), '');
});

test('notify short-circuits without spawning when disabled or both desktop & sound are false', async () => {
  let calls = 0;
  const execFileFn = async () => {
    calls += 1;
    return { stdout: '', stderr: '' };
  };

  const disabledNotifier = notifierMod.createRaceNotifier({
    platform: 'win32',
    execFileFn,
    env: { AGY_COLAB_DISABLE_OS_NOTIFY: '1' },
  });
  const res1 = await disabledNotifier.notify({
    title: 'GPU Ready',
    body: 'A100 claimed',
    desktop: true,
    sound: true,
  });
  assert.deepEqual(res1, { desktopSent: false, soundPlayed: false, platform: 'win32' });
  assert.equal(calls, 0);

  const quietNotifier = notifierMod.createRaceNotifier({
    platform: 'linux',
    execFileFn,
    env: {},
  });
  const res2 = await quietNotifier.notify({
    title: 'GPU Ready',
    body: 'A100 claimed',
    desktop: false,
    sound: false,
  });
  assert.deepEqual(res2, { desktopSent: false, soundPlayed: false, platform: 'linux' });
  assert.equal(calls, 0);
});

test('win32 notifier passes sanitized data via env only, checks WAV payload, and parses stdout flags', async () => {
  const recorded = [];
  const execFileFn = async (file, args, options) => {
    recorded.push({ file, args, options });
    return { stdout: 'DESKTOP_OK\r\nSOUND_OK\r\n', stderr: '' };
  };

  const notifier = notifierMod.createRaceNotifier({
    platform: 'win32',
    execFileFn,
    env: { SystemRoot: 'C:\\Windows' },
  });

  const maliciousTitle = `$(calc) 'toast' "<text>evil</text>" ${'T'.repeat(100)}`;
  const maliciousBody =
    `Bearer token12345678 https://u:p@proxy.local:9000 $(whoami) "<text>body</text>" ` +
    'B'.repeat(240);

  const res = await notifier.notify({
    title: maliciousTitle,
    body: maliciousBody,
    desktop: true,
    sound: true,
  });

  assert.deepEqual(res, { desktopSent: true, soundPlayed: true, platform: 'win32' });
  assert.equal(recorded.length, 1);

  const call = recorded[0];
  assert.equal(call.file, 'powershell.exe');
  assert.equal(call.args[0], '-NoProfile');
  assert.equal(call.args[1], '-NonInteractive');
  assert.equal(call.args[2], '-ExecutionPolicy');
  assert.equal(call.args[3], 'Bypass');
  assert.equal(call.args[4], '-Command');
  const script = call.args[5];
  assert.ok(!script.includes('$(calc)'));
  assert.ok(!script.includes('$(whoami)'));
  assert.ok(!script.includes('evil'));
  assert.ok(!script.includes('proxy.local'));
  assert.ok(script.includes('CreateTextNode'));
  assert.ok(script.includes('<audio silent="true"/>'));

  assert.equal(call.options.windowsHide, true);
  assert.equal(call.options.timeout, 5000);
  assert.equal(call.options.env.AGY_NOTIFY_DESKTOP, '1');
  assert.equal(call.options.env.AGY_NOTIFY_SOUND, '1');
  assert.equal(call.options.env.AGY_NOTIFY_TITLE.length, 80);
  assert.equal(call.options.env.AGY_NOTIFY_BODY.length, 220);
  assert.ok(!call.options.env.AGY_NOTIFY_BODY.includes('token12345678'));
  assert.ok(!call.options.env.AGY_NOTIFY_BODY.includes('u:p@'));
  assert.equal(
    call.options.env.AGY_NOTIFY_WAV_B64,
    notifierMod.buildPleasantChimeWavBuffer().toString('base64')
  );

  // When sound is false, AGY_NOTIFY_WAV_B64 must not be populated
  const desktopOnlyNotifier = notifierMod.createRaceNotifier({
    platform: 'win32',
    execFileFn: async (file, args, options) => {
      recorded.push({ file, args, options });
      return { stdout: 'DESKTOP_OK\n', stderr: '' };
    },
    env: { AGY_NOTIFY_WAV_B64: 'stale-value' },
  });
  const resDesktopOnly = await desktopOnlyNotifier.notify({
    title: 'Colab GPU',
    body: 'T4 ready',
    desktop: true,
    sound: false,
  });
  assert.deepEqual(resDesktopOnly, { desktopSent: true, soundPlayed: false, platform: 'win32' });
  const desktopOnlyCall = recorded[1];
  assert.equal(desktopOnlyCall.options.env.AGY_NOTIFY_SOUND, '0');
  assert.equal(desktopOnlyCall.options.env.AGY_NOTIFY_WAV_B64, undefined);

  // Error in powershell.exe returns graceful false/false without throwing
  const failingNotifier = notifierMod.createRaceNotifier({
    platform: 'win32',
    execFileFn: async () => {
      throw new Error('powershell failed');
    },
    env: {},
  });
  const resFail = await failingNotifier.notify({
    title: 'Colab GPU',
    body: 'H100 ready',
    desktop: true,
    sound: true,
  });
  assert.deepEqual(resFail, { desktopSent: false, soundPlayed: false, platform: 'win32' });
});

test('darwin notifier handles desktop+sound, desktop-only, sound-only (afplay), and errors', async () => {
  const calls = [];
  const notifier = notifierMod.createRaceNotifier({
    platform: 'darwin',
    execFileFn: async (file, args, options) => {
      calls.push({ file, args, options });
      return { stdout: '', stderr: '' };
    },
    env: {},
  });

  const resBoth = await notifier.notify({
    title: 'Colab GPU',
    body: 'A100 80G connected',
    desktop: true,
    sound: true,
  });
  assert.deepEqual(resBoth, { desktopSent: true, soundPlayed: true, platform: 'darwin' });
  assert.equal(calls[0].file, 'osascript');
  assert.deepEqual(calls[0].args.slice(0, 3), ['-l', 'JavaScript', '-e']);
  assert.equal(calls[0].args[4], 'Colab GPU');
  assert.equal(calls[0].args[5], 'A100 80G connected');
  assert.equal(calls[0].args[6], '1');
  assert.equal(calls[0].options.timeout, 4000);

  const resDesktopOnly = await notifier.notify({
    title: 'Colab GPU',
    body: 'L4 connected',
    desktop: true,
    sound: false,
  });
  assert.deepEqual(resDesktopOnly, { desktopSent: true, soundPlayed: false, platform: 'darwin' });
  assert.equal(calls[1].file, 'osascript');
  assert.equal(calls[1].args[6], '0');

  const resSoundOnly = await notifier.notify({
    title: 'Colab GPU',
    body: 'T4 connected',
    desktop: false,
    sound: true,
  });
  assert.deepEqual(resSoundOnly, { desktopSent: false, soundPlayed: true, platform: 'darwin' });
  assert.equal(calls[2].file, 'afplay');
  assert.deepEqual(calls[2].args, ['/System/Library/Sounds/Glass.aiff']);
  assert.equal(calls[2].options.timeout, 4000);

  const failing = notifierMod.createRaceNotifier({
    platform: 'darwin',
    execFileFn: async () => {
      throw new Error('osascript disabled');
    },
    env: {},
  });
  assert.deepEqual(
    await failing.notify({ title: 'Colab', body: 'Test', desktop: true, sound: true }),
    { desktopSent: false, soundPlayed: false, platform: 'darwin' }
  );
  assert.deepEqual(
    await failing.notify({ title: 'Colab', body: 'Test', desktop: false, sound: true }),
    { desktopSent: false, soundPlayed: false, platform: 'darwin' }
  );
});

test('linux notifier handles notify-send, canberra-gtk-play -> paplay fallback, and total failure', async () => {
  // 1. notify-send succeeds, canberra-gtk-play fails -> paplay succeeds
  const fallbackCalls = [];
  const fallbackNotifier = notifierMod.createRaceNotifier({
    platform: 'linux',
    execFileFn: async (file, args, options) => {
      fallbackCalls.push({ file, args, options });
      if (file === 'canberra-gtk-play') {
        throw new Error('ENOENT');
      }
      return { stdout: '', stderr: '' };
    },
    env: {},
  });

  const resFallback = await fallbackNotifier.notify({
    title: 'Colab GPU',
    body: 'G4 runtime ready',
    desktop: true,
    sound: true,
  });
  assert.deepEqual(resFallback, { desktopSent: true, soundPlayed: true, platform: 'linux' });
  assert.equal(fallbackCalls.length, 3);
  assert.equal(fallbackCalls[0].file, 'notify-send');
  assert.deepEqual(fallbackCalls[0].args, ['--app-name=Colab GPU', 'Colab GPU', 'G4 runtime ready']);
  assert.equal(fallbackCalls[0].options.timeout, 4000);
  assert.equal(fallbackCalls[1].file, 'canberra-gtk-play');
  assert.deepEqual(fallbackCalls[1].args, ['-i', 'complete']);
  assert.equal(fallbackCalls[2].file, 'paplay');
  assert.deepEqual(fallbackCalls[2].args, ['/usr/share/sounds/freedesktop/stereo/complete.oga']);

  // 2. canberra-gtk-play succeeds directly (no paplay call)
  const directCalls = [];
  const directNotifier = notifierMod.createRaceNotifier({
    platform: 'linux',
    execFileFn: async (file, args) => {
      directCalls.push({ file, args });
      return { stdout: '', stderr: '' };
    },
    env: {},
  });
  const resDirect = await directNotifier.notify({
    title: 'Colab GPU',
    body: 'L4 ready',
    desktop: false,
    sound: true,
  });
  assert.deepEqual(resDirect, { desktopSent: false, soundPlayed: true, platform: 'linux' });
  assert.equal(directCalls.length, 1);
  assert.equal(directCalls[0].file, 'canberra-gtk-play');

  // 3. Total failure returns { desktopSent: false, soundPlayed: false } gracefully
  const totalFailCalls = [];
  const failingNotifier = notifierMod.createRaceNotifier({
    platform: 'linux',
    execFileFn: async (file) => {
      totalFailCalls.push(file);
      throw new Error(`${file} missing`);
    },
    env: {},
  });
  const resTotalFail = await failingNotifier.notify({
    title: 'Colab GPU',
    body: 'H100 ready',
    desktop: true,
    sound: true,
  });
  assert.deepEqual(resTotalFail, { desktopSent: false, soundPlayed: false, platform: 'linux' });
  assert.deepEqual(totalFailCalls, ['notify-send', 'canberra-gtk-play', 'paplay']);
});
