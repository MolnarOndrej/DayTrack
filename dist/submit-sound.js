const maxDuration = 4;
const fadeDuration = .75;
const playbackGain = .25;
const onsetLevel = .01;
const resumeTimeoutMs = 1000;
const startupWaitMs = 1500;
const backgroundDownloads = 3;
let audio;
let sounds;
const clips = new Map();
const readyClips = new Set();

export async function unlockSubmitAudio() {
  let timeout;
  try {
    // Resume during the submit gesture, before the journal lock is acquired.
    audio ??= new AudioContext();
    if (audio.state === 'running') return;
    const resumed = audio.resume();
    const deadline = new Promise((resolve) => { timeout = setTimeout(resolve, resumeTimeoutMs); });
    // Autoplay restrictions can leave resume pending.
    await Promise.race([resumed, deadline]);
  } catch {
    // Saving a log also works when audio is unavailable.
  } finally {
    clearTimeout(timeout);
  }
}

async function load(path) {
  const response = await fetch(path, { signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new Error(`Could not load ${path}`);
  return response;
}

function loadSounds() {
  sounds ??= load('/submitsounds.json')
    .then((response) => response.json())
    .catch((error) => {
      sounds = undefined;
      throw error;
    });
  return sounds;
}

function loadClip(path) {
  if (!clips.has(path)) {
    clips.set(path, load(`/${path}`)
      .then((response) => response.arrayBuffer())
      .then((bytes) => {
        readyClips.add(path);
        return bytes;
      })
      .catch((error) => {
        clips.delete(path);
        throw error;
      }));
  }
  return clips.get(path);
}

export async function preloadFirstSubmitSound() {
  let timeout;
  try {
    const first = loadSounds().then(([path]) => path && loadClip(path));
    const deadline = new Promise((resolve) => { timeout = setTimeout(resolve, startupWaitMs); });
    return Boolean(await Promise.race([first, deadline]));
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
  }
}

export async function preloadSubmitSounds(onReady) {
  try {
    const pending = (await loadSounds()).filter((path) => !readyClips.has(path));
    if (readyClips.size) onReady();
    async function download() {
      for (let path = pending.shift(); path !== undefined; path = pending.shift()) {
        try {
          await loadClip(path);
          onReady();
        } catch {
          // A failed clip leaves the remaining sounds available to download.
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(backgroundDownloads, pending.length) }, download));
  } catch {
    // Audio is optional when the sound list is unavailable.
  }
  return readyClips.size > 0;
}

function soundOffset(buffer) {
  // Look for an audible onset in the first second and keep 10 ms before it.
  const channels = Array.from({ length: buffer.numberOfChannels }, (_, index) => buffer.getChannelData(index));
  const block = Math.round(buffer.sampleRate / 100);
  const limit = Math.min(buffer.length, buffer.sampleRate);
  const onsetEnergy = onsetLevel ** 2 * block * channels.length;
  for (let start = 0; start + block <= limit; start += block) {
    let energy = 0;
    for (const samples of channels) {
      for (let i = start; i < start + block; i++) energy += samples[i] ** 2;
    }
    if (energy >= onsetEnergy) return Math.max(0, start - block) / buffer.sampleRate;
  }
  return 0;
}

function outputTime(now) {
  const timestamp = audio.getOutputTimestamp?.();
  if (timestamp?.performanceTime) {
    return Math.min(audio.currentTime, timestamp.contextTime + (now - timestamp.performanceTime) / 1000);
  }
  return audio.currentTime - (audio.baseLatency ?? 0) - (audio.outputLatency ?? 0);
}

export async function playSubmitSound(audioReady, canPlay) {
  if (!audio || !readyClips.size || !canPlay()) return;
  try {
    const ready = [...readyClips];
    const path = ready[Math.floor(Math.random() * ready.length)];
    const bytes = await clips.get(path);
    if (!canPlay()) return;
    // Decoding detaches the input buffer. Keep the downloaded bytes for later saves.
    const buffer = await audio.decodeAudioData(bytes.slice(0));
    await audioReady;
    if (audio.state !== 'running' || !canPlay()) return;

    const offset = soundOffset(buffer);
    const duration = Math.min(buffer.duration - offset, maxDuration);
    const source = audio.createBufferSource();
    const volume = audio.createGain();
    source.buffer = buffer;
    source.connect(volume).connect(audio.destination);
    source.onended = () => {
      source.disconnect();
      volume.disconnect();
    };

    const started = audio.currentTime;
    const ends = started + duration;
    volume.gain.setValueAtTime(playbackGain, started);
    if (duration > fadeDuration) {
      volume.gain.setValueAtTime(playbackGain, ends - fadeDuration);
    }
    volume.gain.linearRampToValueAtTime(0, ends);
    source.start(started, offset, duration);
    return { duration, elapsedAt: (now) => outputTime(now) - started };
  } catch {
    // Audio is optional feedback for a saved log.
  }
}
