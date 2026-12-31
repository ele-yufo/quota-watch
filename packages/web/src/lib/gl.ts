/** One fragment shader over a whole canvas, and what keeps such a canvas alive. */
const vertex = `#version 300 es
void main(){vec2 p=vec2((gl_VertexID<<1)&2,gl_VertexID&2);gl_Position=vec4(p*2.-1.,0,1);}`;

/** Shared by the shaders: grain, and the way back from light to a colour on the page. */
export const common = `
float hash(vec2 p){vec3 a=fract(vec3(p.xyx)*.1031);a+=dot(a,a.yzx+33.33);return fract((a.x+a.y)*a.z);}
float noise(float x,float k){float i=floor(x),f=fract(x);f=f*f*(3.-2.*f);return mix(hash(vec2(i,k)),hash(vec2(i+1.,k)),f);}
vec3 srgb(vec3 c){c=clamp(c,0.,1.);return mix(c*12.92,1.055*pow(c,vec3(1./2.4))-.055,step(.0031308,c));}
// Premultiplied. Over the ground it gives c itself, and it lets a halo behind it through.
// Half a step of noise keeps the long gradients from banding.
vec4 over(vec3 c,float a,vec3 ground){
  return vec4(max(vec3(0.),srgb(c)-srgb(ground)*(1.-a)+(hash(gl_FragCoord.xy)-.5)/255.*1.4*a),a);
}`;

export type RGB = [number, number, number];
export type Ground = { width: number; height: number; ground: RGB; light: boolean };

export abstract class Painter {
  protected gl: WebGL2RenderingContext;
  protected at: Record<string, WebGLUniformLocation | null> = {};

  constructor(
    private canvas: HTMLCanvasElement,
    private fragment: string,
  ) {
    const gl = canvas.getContext("webgl2", { antialias: false, depth: false });
    if (!gl) throw new Error("WebGL2 is not available");
    this.gl = gl;
    this.build();
  }
  get lost() {
    return this.gl.isContextLost();
  }
  /** A page may hold only so many contexts; the oldest is dropped for a new one. */
  release() {
    this.gl.getExtension("WEBGL_lose_context")?.loseContext();
  }
  /** Also after a lost context has come back; everything has to be set again then. */
  build() {
    const { gl } = this;
    const program = gl.createProgram();
    for (const [type, source] of [
      [gl.VERTEX_SHADER, vertex],
      [gl.FRAGMENT_SHADER, this.fragment],
    ] as const) {
      const shader = gl.createShader(type)!;
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
      gl.deleteShader(shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS))
      throw new Error(gl.getProgramInfoLog(program) || "The shader could not be compiled");
    gl.useProgram(program);
    for (let i = gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS) - 1; i >= 0; i--) {
      const { name } = gl.getActiveUniform(program, i)!;
      this.at[name.replace("[0]", "")] = gl.getUniformLocation(program, name);
    }
  }
  protected prepare({ width, height, ground, light }: Ground) {
    const { gl, at, canvas } = this;
    const scale = Math.min(devicePixelRatio || 1, 2);
    const w = Math.round(width * scale);
    const h = Math.round(height * scale);
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    gl.viewport(0, 0, w, h);
    gl.uniform2f(at.size, width, height);
    gl.uniform1f(at.scale, scale);
    gl.uniform1i(at.light, +light);
    gl.uniform3fv(at.ground, ground);
  }
}

/**
 * Runs a painter for a canvas inside a box: repeats `frame` for as long as it
 * reports a change, and plans again after a change of size, theme or context.
 * Without a live context the box is marked `css` and shows its plain version.
 */
export function mount<P extends Painter>(
  box: HTMLElement,
  surface: HTMLCanvasElement,
  make: () => P,
  hooks: {
    fits?: () => boolean;
    plan: (painter: P, on: Ground) => boolean;
    frame: (painter: P, step: number, calm: boolean) => boolean;
  },
) {
  const calm = matchMedia("(prefers-reduced-motion: reduce)");
  const dark = matchMedia("(prefers-color-scheme: dark)");
  let painter: P | undefined;
  let request = 0;
  let until = 0;
  let before = 0;

  const drawable = () => {
    if (painter && !painter.lost && hooks.fits?.() !== false) return true;
    cancelAnimationFrame(request);
    request = 0;
    box.dataset.lit = "css";
    return false;
  };
  const draw = (time: number) => {
    request = 0;
    if (!drawable()) return;
    const step = before ? Math.min(64, time - before) : 16;
    before = time;
    if (hooks.frame(painter!, step, calm.matches)) {
      until = Math.max(until, time + 120);
      box.dataset.lit = "gl";
    }
    if (time < until) request = requestAnimationFrame(draw);
    else before = 0;
  };
  const wake = (span = 700) => {
    until = Math.max(until, performance.now() + span);
    if (!request && painter) request = requestAnimationFrame(draw);
  };
  const plan = () => {
    if (!drawable()) return;
    const { width, height } = surface.getBoundingClientRect();
    if (!width || !height) return;
    const ground = (getComputedStyle(surface).color.match(/[\d.]+/g) ?? []).slice(0, 3).map((n) => {
      const x = Number(n) / 255;
      return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
    }) as RGB;
    const [r, g, b] = ground;
    const light = 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.3;
    if (hooks.plan(painter!, { width, height, ground, light })) wake();
  };
  const start = () => {
    try {
      if (painter) painter.build();
      else painter = make();
      plan();
    } catch {
      painter = undefined;
      box.dataset.lit = "css";
    }
  };
  const lost = (event: Event) => {
    event.preventDefault();
    drawable();
  };
  const size = new ResizeObserver(plan);
  const theme = new MutationObserver(plan);
  start();
  size.observe(box);
  size.observe(surface);
  theme.observe(document.documentElement, { attributeFilter: ["data-theme"] });
  dark.addEventListener("change", plan);
  surface.addEventListener("webglcontextlost", lost);
  surface.addEventListener("webglcontextrestored", start);
  return {
    wake,
    plan,
    calm,
    end() {
      cancelAnimationFrame(request);
      size.disconnect();
      theme.disconnect();
      dark.removeEventListener("change", plan);
      surface.removeEventListener("webglcontextlost", lost);
      surface.removeEventListener("webglcontextrestored", start);
      // Effects also run twice on a canvas that stays; only a removed one is done.
      setTimeout(() => surface.isConnected || painter?.release());
    },
  };
}
