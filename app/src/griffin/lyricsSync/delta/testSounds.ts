import { random } from '../align/synth';
import { ENVELOPE_RATE } from './envelope';

/** Made-up sounds for the tests. Arithmetic only: no file, and the same on every machine but for the last digits of sin and exp. */

export interface Rendering {
  sec?: number;
  /** Seconds the song starts after the sound does; before it, whatever led up to it is heard. */
  lateSec?: number;
  gain?: number;
  /** How loud a hiss of its own it has: no two encodings are the same. */
  hiss?: number;
  /** How hard it is pushed into the ceiling, as loud masters are. */
  press?: number;
  /** How many times as fast. */
  speed?: number;
}

/** Notes at no regular time, of no regular strength: a song that is like no other stretch of itself. */
export function song(seed: number, { sec = 30, lateSec = 0, gain = 0.5, hiss = 0, press = 0, speed = 1 }: Rendering = {}): Float32Array {
  const next = random(seed);
  const out = new Float32Array(Math.round(sec * ENVELOPE_RATE));
  for (let at = -10; at < sec * speed + 10; at += 0.1 + 0.5 * next()) {
    const [strength, fade, pitch] = [0.15 + 0.85 * next() ** 2, 0.06 + 0.5 * next(), 110 + 900 * next()];
    const from = at / speed + lateSec;
    const last = Math.min(out.length, Math.ceil((from + 6 * fade) * ENVELOPE_RATE));
    for (let s = Math.max(0, Math.ceil(from * ENVELOPE_RATE)); s < last; s++) {
      const t = s / ENVELOPE_RATE - from;
      out[s]! += strength * Math.min(1, t / 0.005) * Math.exp(-t / fade) * Math.sin(2 * Math.PI * pitch * t);
    }
  }
  const noise = random(seed * 31 + Math.round(1000 * lateSec) + Math.round(1e6 * hiss));
  return out.map((v) => gain * (press ? Math.tanh(press * v) : v) + hiss * (2 * noise() - 1));
}

/** One beat over and over. */
export function loop(lateSec: number, sec = 30, beatSec = 0.5): Float32Array {
  return Float32Array.from({ length: sec * ENVELOPE_RATE }, (_, s) => {
    const t = (((s / ENVELOPE_RATE - lateSec) % beatSec) + beatSec) % beatSec;
    return 0.6 * Math.exp(-t / 0.08) * Math.sin(2 * Math.PI * 180 * t);
  });
}

/** An even hiss with one click in it. */
export function click(atSec: number, floor: number, seed: number, sec = 30): Float32Array {
  const noise = random(seed);
  return Float32Array.from({ length: sec * ENVELOPE_RATE }, (_, s) => (Math.abs(s / ENVELOPE_RATE - atSec) < 0.01 ? 0.9 : floor * (2 * noise() - 1)));
}
