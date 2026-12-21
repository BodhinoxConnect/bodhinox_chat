// The picture of Khaga's glass face (khaga-orb.tsx); the petals and ring over it are khaga-sun.tsx. The light is three waves, one red, one green, one blue,
// moving slightly out of step: white where they meet, colour where they part (how Siri's light works since
// iOS 27). Under it silk-like light, round it a bright rim, and a glow cast on the page.

export const VERTEX = 'attribute vec2 aPos; varying vec2 vP; void main() { vP = aPos; gl_Position = vec4(aPos, 0.0, 1.0); }';

export const FRAGMENT = `
precision highp float;
varying vec2 vP;
uniform float uTime, uWake, uListen, uThink, uSpeak, uLevel;
uniform vec2 uGaze;

float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), f.x), f.y);
}
float bell(float x, float w) { return exp(-x * x / (w * w)); }
/* 1 at or under lo, 0 at or over hi. */
float fall(float hi, float lo, float x) { return 1.0 - smoothstep(lo, hi, x); }
/* Khaga's own colours round the circle: sun orange, rose, violet, azure (no green). */
vec3 spectrum(float a) {
  float w = 0.5 + 0.5 * cos(6.28318 * a);
  return mix(vec3(0.22, 0.48, 1.0), vec3(1.0, 0.46, 0.12), w) + vec3(0.45, 0.0, 0.30) * w * (1.0 - w);
}

void main() {
  // The face fills 0.468 of the picture, just under the ring; the rest is room for the petals and the glow.
  vec2 p = vP / 0.468;
  float r = length(p);
  float ang = atan(p.y, p.x);
  float t = uTime;
  float px = 0.012;
  float inside = 1.0 - smoothstep(1.0 - px, 1.0 + px, r);
  float z = sqrt(max(0.0, 1.0 - r * r));

  // The horizon: sinks when asleep, leans with the look, ripples with typing and speech.
  float x = p.x * 1.1 - uGaze.x * 0.06;
  float line = mix(-0.82, -0.46, uWake) - uGaze.y * 0.03;
  float voice = (0.30 + uListen * 0.35 + uSpeak * 0.70) * uLevel;
  float pace = t * 0.85 + uThink * sin(t * 2.2) * 0.8;
  // Thick in the middle, a thread where it meets the glass.
  float env = pow(max(0.0, 1.0 - x * x), 1.6);
  float d = p.y - line;
  float power = mix(0.22, 1.0, uWake) * (0.94 + 0.06 * sin(t * 1.5) + 0.35 * uLevel);

  vec3 light = vec3(0.0);
  vec3 touch = vec3(0.0);
  for (int i = 0; i < 3; i++) {
    float k = float(i) - 1.0;
    float ph = pace + k * (0.62 + 0.28 * sin(t * 0.23) + 0.5 * uLevel);
    float mid = env * (0.100 * sin(x * 2.5 + ph) + 0.050 * sin(x * 4.1 - ph * 1.35 + k)
              + voice * (0.150 * sin(x * 6.0 - t * 7.5 + k * 0.7) + 0.070 * sin(x * 10.0 + t * 9.0 + k)));
    float thick = 0.007 + env * (0.062 + 0.030 * sin(ph * 0.8 + x * 1.7) + 0.085 * uLevel) * mix(0.35, 1.0, uWake);
    float e = d - mid;
    float body = fall(thick + 0.030, thick - 0.012, e) * smoothstep(-thick - 0.075, -thick + 0.020, e);
    float haze = exp(-abs(e) * 6.5) * 0.20 * env + exp(-abs(e) * 2.6) * 0.055 * env;
    float v = body * (0.22 + 0.95 * env) + haze;
    float rimTouch = bell(e, 0.30);
    if (i == 0) { light.r = v; touch.r = rimTouch; }
    else if (i == 1) { light.g = v * 0.92; touch.g = rimTouch * 0.85; }
    else { light.b = v; touch.b = rimTouch; }
  }
  // Pure red, green and blue are harsh: pull them to orange, mint and azure.
  light = mat3(1.0, 0.30, 0.10, 0.10, 0.92, 0.28, 0.10, 0.34, 1.0) * light;

  vec3 c = vec3(0.012, 0.012, 0.018);
  // Clearer glass below the line, lit by it.
  c += fall(0.02, -0.7, d) * vec3(0.060, 0.068, 0.095) * uWake;
  float silk = noise(vec2(x * 2.4 + t * 0.16, d * 3.2 - t * 0.22) + noise(p * 2.0 - t * 0.12) * 1.8);
  float threads = pow(1.0 - abs(silk * 2.0 - 1.0), 6.0);
  float below = fall(0.0, -0.22, d) * exp(d * 1.9);
  c += threads * below * mix(vec3(0.10, 0.36, 1.0), vec3(0.85, 0.28, 0.75), smoothstep(-0.7, 0.7, x + 0.4 * sin(t * 0.4))) * 0.42 * power;
  c += light * power * 1.25;

  // Thinking: two lights race round inside the rim.
  float rim = pow(1.0 - z, 2.6);
  float run = pow(max(0.0, cos(ang - t * 3.6)), 14.0) + 0.7 * pow(max(0.0, cos(ang - t * 3.6 + 3.14159)), 14.0);
  c += rim * spectrum(ang / 6.28318 + t * 0.12) * (0.14 + 0.16 * uWake + 2.2 * uThink * run + 0.3 * uLevel);
  // Where the waves touch the glass its edge takes their colours.
  c += pow(1.0 - z, 1.8) * touch * (0.75 + 0.8 * uLevel) * power;
  c += pow(rim, 3.0) * vec3(0.9, 0.95, 1.0) * 0.35;
  // A soft window of light on the top of the glass.
  c += bell(length((p - vec2(-0.30, 0.66)) * vec2(1.0, 2.6)), 0.36) * 0.10;

  // Outside the ring: sunlight, strongest underneath, with a little rose in it.
  float far = max(0.0, r - 1.18);
  float edge = 1.0 - smoothstep(0.45, 0.93, far);
  float under = 0.35 + 0.65 * fall(0.3, -1.0, p.y);
  vec3 shed = mix(vec3(1.0, 0.56, 0.16), vec3(1.0, 0.30, 0.26), fall(0.35, -0.75, p.y + 0.35 * sin(ang * 2.0 + t * 0.5)));
  shed = mix(shed, spectrum(ang / 6.28318 + t * 0.12), 0.25 * uThink);
  float glow = exp(-far * 2.9) * edge * under * (0.10 + 0.42 * uWake) * (0.85 + 0.12 * sin(t * 1.5) + 0.9 * uLevel);

  c = 1.0 - exp(-c * 1.35);
  c += (hash(gl_FragCoord.xy + t) - 0.5) / 160.0;
  float a = inside + (1.0 - inside) * glow;
  gl_FragColor = vec4(max(c, 0.0) * inside + shed * glow * (1.0 - inside), clamp(a, 0.0, 1.0));
}`;
