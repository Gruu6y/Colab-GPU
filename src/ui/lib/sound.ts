type AudioContextConstructor = typeof AudioContext;

interface AudioWindow {
  AudioContext?: AudioContextConstructor;
  webkitAudioContext?: AudioContextConstructor;
}

/**
 * Play a soft 0.36s C5 -> G5 two-tone Web Audio chime with smooth gain envelopes.
 * Closes the temporary AudioContext ~600ms after playback to avoid leaking contexts.
 */
export async function playWebAudioChime(): Promise<boolean> {
  if (typeof window === 'undefined') return false;
  const audioWin = window as unknown as AudioWindow;
  const AudioCtx = audioWin.AudioContext ?? audioWin.webkitAudioContext;
  if (!AudioCtx) return false;

  let ctx: AudioContext | null = null;
  try {
    ctx = new AudioCtx();
    if (ctx.state === 'suspended') {
      await ctx.resume();
    }
    if (ctx.state !== 'running') {
      void ctx.close().catch(() => undefined);
      return false;
    }

    const now = ctx.currentTime;
    const notes: Array<{ freq: number; start: number; duration: number; gain: number }> = [
      { freq: 523.25, start: 0, duration: 0.17, gain: 0.14 },
      { freq: 783.99, start: 0.14, duration: 0.22, gain: 0.16 },
    ];

    for (const note of notes) {
      const t0 = now + note.start;
      const t1 = t0 + note.duration;

      const osc = ctx.createOscillator();
      const harmonic = ctx.createOscillator();
      const env = ctx.createGain();
      const harmEnv = ctx.createGain();

      osc.type = 'sine';
      osc.frequency.setValueAtTime(note.freq, t0);

      harmonic.type = 'sine';
      harmonic.frequency.setValueAtTime(note.freq * 2, t0);

      env.gain.setValueAtTime(0.0001, t0);
      env.gain.exponentialRampToValueAtTime(note.gain, t0 + 0.015);
      env.gain.exponentialRampToValueAtTime(0.0001, t1);

      harmEnv.gain.setValueAtTime(0.0001, t0);
      harmEnv.gain.exponentialRampToValueAtTime(note.gain * 0.28, t0 + 0.015);
      harmEnv.gain.exponentialRampToValueAtTime(0.0001, t1);

      osc.connect(env);
      harmonic.connect(harmEnv);
      env.connect(ctx.destination);
      harmEnv.connect(ctx.destination);

      osc.start(t0);
      harmonic.start(t0);
      osc.stop(t1 + 0.02);
      harmonic.stop(t1 + 0.02);
    }

    const activeCtx = ctx;
    window.setTimeout(() => {
      void activeCtx.close().catch(() => undefined);
    }, 600);
    return true;
  } catch {
    if (ctx) {
      void ctx.close().catch(() => undefined);
    }
    return false;
  }
}
