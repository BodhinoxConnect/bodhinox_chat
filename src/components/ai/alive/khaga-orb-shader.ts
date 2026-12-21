// The picture of Khaga (khaga-orb.tsx): a real sun. A ball of moving fire (noise folded into itself, hotter
// parts whiter, the edge darker and redder as on photographs of the sun), eight restless flames round it
// (the eight petals of the logo) and the glow of its corona.

export const VERTEX = 'attribute vec2 aPos; varying vec2 vP; void main() { vP = aPos; gl_Position = vec4(aPos, 0.0, 1.0); }';

export const FRAGMENT = `
precision highp float;
varying vec2 vP;
uniform float uTime, uWake, uListen, uThink, uSpeak, uLevel;
uniform vec2 uGaze;

float hash(vec3 p) {
  p = fract(p * vec3(0.1031, 0.1030, 0.0973));
  p += dot(p, p.yxz + 33.33);
  return fract((p.x + p.y) * p.z);
}
float noise(vec3 p) {
  vec3 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(mix(hash(i), hash(i + vec3(1, 0, 0)), f.x), mix(hash(i + vec3(0, 1, 0)), hash(i + vec3(1, 1, 0)), f.x), f.y),
    mix(mix(hash(i + vec3(0, 0, 1)), hash(i + vec3(1, 0, 1)), f.x), mix(hash(i + vec3(0, 1, 1)), hash(i + vec3(1, 1, 1)), f.x), f.y), f.z);
}
float fbm(vec3 p) {
  float v = 0.0, a = 0.5;
  for (int i = 0; i < 4; i++) { v += a * noise(p); p = p * 2.03 + 11.7; a *= 0.5; }
  return v;
}
/* Fire from ember to white. */
vec3 fire(float h) {
  vec3 c = mix(vec3(0.16, 0.012, 0.0), vec3(0.80, 0.13, 0.01), smoothstep(0.05, 0.34, h));
  c = mix(c, vec3(1.0, 0.42, 0.05), smoothstep(0.28, 0.54, h));
  c = mix(c, vec3(1.0, 0.76, 0.26), smoothstep(0.50, 0.80, h));
  return mix(c, vec3(1.0, 0.97, 0.82), smoothstep(0.80, 1.12, h));
}

void main() {
  // The ball fills 0.5 of the picture; the rest is room for flames and glow.
  vec2 p = vP / 0.5;
  float t = uTime;
  float r = length(p);
  float inside = 1.0 - smoothstep(0.985, 1.01, r);
  float heat = mix(0.34, 1.0, uWake);

  // The surface: turns slowly like a globe, and a little with the look.
  float z = sqrt(max(0.0, 1.0 - r * r));
  float a = t * 0.07 + uGaze.x * 0.12;
  vec3 s = vec3(p.x * cos(a) + z * sin(a), p.y + uGaze.y * 0.08, z * cos(a) - p.x * sin(a));
  float swirl = fbm(s * 2.1 + vec3(0.0, t * 0.10, t * 0.07));
  float plasma = fbm(s * 3.2 + swirl * 2.6 - vec3(t * 0.09, 0.0, t * 0.12));
  float veins = pow(1.0 - abs(noise(s * 4.2 + swirl * 3.4 + t * 0.16) * 2.0 - 1.0), 5.0) * smoothstep(0.12, 0.65, z);
  float grain = noise(s * 17.0 + plasma * 5.0 + vec3(0.0, 0.0, t * 0.7));
  float h = 0.18 + plasma * 0.82 + veins * 0.30 + (grain - 0.5) * 0.20;
  // Typing and speech send rings of heat over it; thinking sends a bright band round.
  h += uLevel * (0.16 + 0.16 * sin(r * 11.0 - t * 9.0)) + uThink * 0.24 * pow(max(0.0, sin(s.x * 2.4 + t * 3.4)), 3.0);
  h = h * heat * mix(0.60, 1.05, pow(z, 0.55));
  vec3 ball = fire(h);
  // The thin hot air at its edge.
  ball += pow(1.0 - z, 3.0) * vec3(1.0, 0.40, 0.08) * 0.75 * heat;

  // The flames, at eight places that wander a little.
  float d = max(0.0, r - 1.0);
  vec2 dir = p / max(r, 0.001);
  float lick = fbm(vec3(dir * 2.6, d * 1.5 - t * 0.42));
  float fine = fbm(vec3(dir * 6.5, d * 2.6 - t * 0.95));
  float ang = atan(p.y, p.x) + (lick - 0.47) * (0.7 + d * 1.6);
  float lobe = pow(0.5 + 0.5 * cos(ang * 8.0 - t * 0.35), 1.6);
  float wave = uThink * pow(max(0.0, cos(atan(p.y, p.x) + t * 4.2)), 4.0);
  float tall = (0.05 + 0.92 * lobe * smoothstep(0.24, 0.66, lick) + 0.12 * fine) * mix(0.16, 1.0, uWake)
             * (1.0 + 0.55 * uLevel + 0.12 * sin(t * 1.5)) + wave * 0.26;
  float flame = pow(1.0 - smoothstep(0.0, max(tall, 0.01), d), 1.35) * (0.55 + 0.75 * fine);
  float corona = (exp(-d * 9.0) * 0.55 + exp(-d * 3.0) * 0.30 * (0.6 + 0.8 * lick)) * mix(0.22, 1.0, uWake) * (1.0 + 0.45 * uLevel);
  float fade = 1.0 - smoothstep(0.60, 0.96, d);
  float af = clamp(flame * 1.15, 0.0, 1.0) * fade;
  float ac = clamp(corona, 0.0, 1.0) * fade;
  vec3 outer = fire(max(flame * 0.78 * heat + 0.12, 0.42 * uWake)) * af + vec3(1.0, 0.44, 0.10) * ac * (1.0 - af);
  float alpha = af + ac * (1.0 - af);

  gl_FragColor = vec4(mix(outer, min(ball, 1.0), inside), mix(alpha, 1.0, inside));
}`;
