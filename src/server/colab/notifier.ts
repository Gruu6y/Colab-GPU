import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { scrubSecretsFromText } from '../net/proxy-pool.js';

export interface RaceNotifyPayload {
  title: string;
  body: string;
  desktop: boolean;
  sound: boolean;
}

export interface RaceNotifyResult {
  desktopSent: boolean;
  soundPlayed: boolean;
  platform: NodeJS.Platform;
}

export interface RaceNotifier {
  notify(payload: RaceNotifyPayload): Promise<RaceNotifyResult>;
}

export type ExecFileLike = (
  file: string,
  args: readonly string[],
  options: { timeout?: number; windowsHide?: boolean; env?: NodeJS.ProcessEnv }
) => Promise<{ stdout: string; stderr: string }>;

export interface CreateRaceNotifierOptions {
  platform?: NodeJS.Platform;
  execFileFn?: ExecFileLike;
  env?: NodeJS.ProcessEnv;
}

const SAMPLE_RATE = 16_000;
const CHIME_DURATION_SECONDS = 0.36;
const CHIME_TOTAL_SAMPLES = Math.round(SAMPLE_RATE * CHIME_DURATION_SECONDS); // 5760
const SEGMENT_SPLIT_SECONDS = 0.15;
const FADE_IN_SECONDS = 0.008;
const WAV_HEADER_BYTES = 44;

const TITLE_MAX_LEN = 80;
const BODY_MAX_LEN = 220;
const WIN_TIMEOUT_MS = 5_000;
const POSIX_TIMEOUT_MS = 4_000;

const DARWIN_JXA_NOTIFY_SCRIPT =
  'function run(argv){var a=Application.currentApplication();a.includeStandardAdditions=true;var o={withTitle:argv[0]};if(argv[2]==="1")o.soundName="Glass";a.displayNotification(argv[1],o);}';

const WIN_PS_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "if ($env:AGY_NOTIFY_DESKTOP -eq '1') {",
  '  try {',
  '    $null = [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]',
  '    $null = [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]',
  '    $xml = New-Object Windows.Data.Xml.Dom.XmlDocument',
  "    $xml.LoadXml('<toast><visual><binding template=\"ToastGeneric\"><text id=\"1\"></text><text id=\"2\"></text></binding></visual><audio silent=\"true\"/></toast>')",
  "    $nodes = $xml.GetElementsByTagName('text')",
  '    $null = $nodes.Item(0).AppendChild($xml.CreateTextNode([string]$env:AGY_NOTIFY_TITLE))',
  '    $null = $nodes.Item(1).AppendChild($xml.CreateTextNode([string]$env:AGY_NOTIFY_BODY))',
  '    $toast = [Windows.UI.Notifications.ToastNotification]::new($xml)',
  "    $appId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'",
  '    [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show($toast)',
  "    Write-Output 'DESKTOP_OK'",
  '  } catch {',
  '    try {',
  '      Add-Type -AssemblyName System.Windows.Forms,System.Drawing',
  '      $n = New-Object System.Windows.Forms.NotifyIcon',
  '      $n.Icon = [System.Drawing.SystemIcons]::Information',
  '      $n.Visible = $true',
  '      $n.ShowBalloonTip(4000, [string]$env:AGY_NOTIFY_TITLE, [string]$env:AGY_NOTIFY_BODY, [System.Windows.Forms.ToolTipIcon]::Info)',
  '      Start-Sleep -Milliseconds 600',
  '      $n.Dispose()',
  "      Write-Output 'DESKTOP_OK'",
  '    } catch {}',
  '  }',
  '}',
  "if ($env:AGY_NOTIFY_SOUND -eq '1') {",
  '  try {',
  '    $bytes = [Convert]::FromBase64String([string]$env:AGY_NOTIFY_WAV_B64)',
  '    $ms = New-Object System.IO.MemoryStream(,$bytes)',
  '    $player = $null',
  '    try {',
  '      $player = New-Object System.Media.SoundPlayer($ms)',
  '      $player.PlaySync()',
  "      Write-Output 'SOUND_OK'",
  '    } finally {',
  '      if ($null -ne $player) { $player.Dispose() }',
  '      $ms.Dispose()',
  '    }',
  '  } catch {',
  '    try {',
  '      [System.Media.SystemSounds]::Asterisk.Play()',
  '      Start-Sleep -Milliseconds 400',
  "      Write-Output 'SOUND_OK'",
  '    } catch {}',
  '  }',
  '}',
].join('\n');

const execFileAsync = promisify(execFile);

let cachedChimeWavBuffer: Buffer | null = null;
let cachedChimeWavBase64: string | null = null;

/**
 * Generates and caches a pleasant two-tone C5 -> G5 PCM WAV chime in memory.
 */
export function buildPleasantChimeWavBuffer(): Buffer {
  if (cachedChimeWavBuffer) {
    return cachedChimeWavBuffer;
  }

  const dataBytes = CHIME_TOTAL_SAMPLES * 2;
  const buf = Buffer.alloc(WAV_HEADER_BYTES + dataBytes);

  // RIFF/WAVE 16-bit mono PCM header
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16); // PCM fmt chunk size
  buf.writeUInt16LE(1, 20); // PCM format
  buf.writeUInt16LE(1, 22); // Mono
  buf.writeUInt32LE(SAMPLE_RATE, 24);
  buf.writeUInt32LE(SAMPLE_RATE * 2, 28); // Byte rate
  buf.writeUInt16LE(2, 32); // Block align
  buf.writeUInt16LE(16, 34); // Bits per sample
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);

  for (let i = 0; i < CHIME_TOTAL_SAMPLES; i += 1) {
    const t = i / SAMPLE_RATE;
    let sample: number;
    if (t < SEGMENT_SPLIT_SECONDS) {
      const fadeIn = Math.min(1, t / FADE_IN_SECONDS);
      const env = fadeIn * Math.exp(-t * 10);
      sample =
        env *
        (0.26 * Math.sin(2 * Math.PI * 523.25 * t) +
          0.07 * Math.sin(2 * Math.PI * 1046.5 * t));
    } else {
      const localT = t - SEGMENT_SPLIT_SECONDS;
      const fadeIn = Math.min(1, localT / FADE_IN_SECONDS);
      const env = fadeIn * Math.exp(-localT * 9);
      sample =
        env *
        (0.30 * Math.sin(2 * Math.PI * 783.99 * localT) +
          0.08 * Math.sin(2 * Math.PI * 1567.98 * localT));
    }
    const clamped = Math.max(-1, Math.min(1, sample));
    buf.writeInt16LE(Math.round(clamped * 32767), WAV_HEADER_BYTES + i * 2);
  }

  cachedChimeWavBuffer = buf;
  return cachedChimeWavBuffer;
}

function getChimeWavBase64(): string {
  if (!cachedChimeWavBase64) {
    cachedChimeWavBase64 = buildPleasantChimeWavBuffer().toString('base64');
  }
  return cachedChimeWavBase64;
}

/**
 * Scrubs secrets, strips control characters, collapses whitespace, and bounds length.
 */
export function sanitizeNotifyText(input: string, maxLen: number): string {
  const raw = typeof input === 'string' ? input : String(input ?? '');
  const limit = Number.isFinite(maxLen) ? Math.max(0, Math.floor(maxLen)) : 0;
  if (limit === 0) {
    return '';
  }
  const scrubbed = scrubSecretsFromText(raw);
  return scrubbed
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, limit);
}

const defaultExecFile: ExecFileLike = async (file, args, options) => {
  const { stdout, stderr } = await execFileAsync(file, [...args], {
    timeout: options.timeout ?? WIN_TIMEOUT_MS,
    windowsHide: options.windowsHide ?? true,
    env: options.env,
    encoding: 'utf8',
    maxBuffer: 1024 * 1024,
  });
  return {
    stdout: typeof stdout === 'string' ? stdout : String(stdout ?? ''),
    stderr: typeof stderr === 'string' ? stderr : String(stderr ?? ''),
  };
};

async function notifyWin32(
  execFileFn: ExecFileLike,
  baseEnv: NodeJS.ProcessEnv,
  safeTitle: string,
  safeBody: string,
  payload: RaceNotifyPayload
): Promise<RaceNotifyResult> {
  const childEnv: NodeJS.ProcessEnv = {
    ...baseEnv,
    AGY_NOTIFY_TITLE: safeTitle,
    AGY_NOTIFY_BODY: safeBody,
    AGY_NOTIFY_DESKTOP: payload.desktop ? '1' : '0',
    AGY_NOTIFY_SOUND: payload.sound ? '1' : '0',
  };
  if (payload.sound) {
    childEnv.AGY_NOTIFY_WAV_B64 = getChimeWavBase64();
  } else {
    delete childEnv.AGY_NOTIFY_WAV_B64;
  }

  try {
    const { stdout } = await execFileFn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', WIN_PS_SCRIPT],
      {
        timeout: WIN_TIMEOUT_MS,
        windowsHide: true,
        env: childEnv,
      }
    );
    const out = typeof stdout === 'string' ? stdout : '';
    return {
      desktopSent: Boolean(payload.desktop && out.includes('DESKTOP_OK')),
      soundPlayed: Boolean(payload.sound && out.includes('SOUND_OK')),
      platform: 'win32',
    };
  } catch {
    return { desktopSent: false, soundPlayed: false, platform: 'win32' };
  }
}

async function notifyDarwin(
  execFileFn: ExecFileLike,
  baseEnv: NodeJS.ProcessEnv,
  safeTitle: string,
  safeBody: string,
  payload: RaceNotifyPayload
): Promise<RaceNotifyResult> {
  let desktopSent = false;
  let soundPlayed = false;

  if (payload.desktop) {
    try {
      await execFileFn(
        'osascript',
        [
          '-l',
          'JavaScript',
          '-e',
          DARWIN_JXA_NOTIFY_SCRIPT,
          safeTitle,
          safeBody,
          payload.sound ? '1' : '0',
        ],
        { timeout: POSIX_TIMEOUT_MS, windowsHide: true, env: baseEnv }
      );
      desktopSent = true;
      soundPlayed = Boolean(payload.sound);
    } catch {
      desktopSent = false;
      soundPlayed = false;
    }
  } else if (payload.sound) {
    try {
      await execFileFn('afplay', ['/System/Library/Sounds/Glass.aiff'], {
        timeout: POSIX_TIMEOUT_MS,
        windowsHide: true,
        env: baseEnv,
      });
      soundPlayed = true;
    } catch {
      soundPlayed = false;
    }
  }

  return { desktopSent, soundPlayed, platform: 'darwin' };
}

async function notifyPosix(
  execFileFn: ExecFileLike,
  baseEnv: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  safeTitle: string,
  safeBody: string,
  payload: RaceNotifyPayload
): Promise<RaceNotifyResult> {
  let desktopSent = false;
  let soundPlayed = false;

  if (payload.desktop) {
    try {
      await execFileFn(
        'notify-send',
        ['--app-name=Colab GPU', safeTitle, safeBody],
        { timeout: POSIX_TIMEOUT_MS, windowsHide: true, env: baseEnv }
      );
      desktopSent = true;
    } catch {
      desktopSent = false;
    }
  }

  if (payload.sound) {
    try {
      await execFileFn('canberra-gtk-play', ['-i', 'complete'], {
        timeout: POSIX_TIMEOUT_MS,
        windowsHide: true,
        env: baseEnv,
      });
      soundPlayed = true;
    } catch {
      try {
        await execFileFn('paplay', ['/usr/share/sounds/freedesktop/stereo/complete.oga'], {
          timeout: POSIX_TIMEOUT_MS,
          windowsHide: true,
          env: baseEnv,
        });
        soundPlayed = true;
      } catch {
        soundPlayed = false;
      }
    }
  }

  return { desktopSent, soundPlayed, platform };
}

/**
 * Creates an OS-native race completion notifier for desktop toast and sound alerts.
 */
export function createRaceNotifier(options?: CreateRaceNotifierOptions): RaceNotifier {
  const platform: NodeJS.Platform = options?.platform ?? process.platform;
  const execFileFn: ExecFileLike = options?.execFileFn ?? defaultExecFile;

  return {
    async notify(payload: RaceNotifyPayload): Promise<RaceNotifyResult> {
      const env = options?.env ?? process.env;
      if ((!payload.desktop && !payload.sound) || env.AGY_COLAB_DISABLE_OS_NOTIFY === '1') {
        return { desktopSent: false, soundPlayed: false, platform };
      }

      const safeTitle = sanitizeNotifyText(payload.title, TITLE_MAX_LEN);
      const safeBody = sanitizeNotifyText(payload.body, BODY_MAX_LEN);

      try {
        if (platform === 'win32') {
          return await notifyWin32(execFileFn, env, safeTitle, safeBody, payload);
        }
        if (platform === 'darwin') {
          return await notifyDarwin(execFileFn, env, safeTitle, safeBody, payload);
        }
        return await notifyPosix(execFileFn, env, platform, safeTitle, safeBody, payload);
      } catch {
        return { desktopSent: false, soundPlayed: false, platform };
      }
    },
  };
}
