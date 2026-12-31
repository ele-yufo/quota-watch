import { common, Painter, type Ground, type RGB } from "./gl";
import { band, most } from "./shape";

/** Concentric arcs of brushed metal under one light. Everything is concentric,
    so the light runs across all of them as a single fan, as on a watch dial. */
export type Plan = Ground & {
  /** Common centre, outer radius and distance between arcs, in CSS pixels. */
  x: number;
  y: number;
  radius: number;
  pitch: number;
  colours: RGB[];
};

const fragment = `#version 300 es
precision highp float;
out vec4 result;
uniform vec2 size,centre;
uniform float scale,radius,pitch,width,sun;
uniform bool light;
uniform int count;
uniform float level[${most}],shown[${most}];
uniform vec3 colour[${most}];
uniform vec3 ground;
const float PI=3.14159265;
${common}
// Distance to an arc with round ends, from the left foot over part t of a half turn.
float arc(vec2 p,float angle,float r,float t,float h){
  float a=PI*t;
  if(angle>=0.&&angle<=a)return abs(length(p)-r)-h;
  return min(length(p-vec2(-r,0.)),length(p-vec2(-cos(a),sin(a))*r))-h;
}
void main(){
  vec2 px=vec2(gl_FragCoord.x,size.y*scale-gl_FragCoord.y)/scale;
  vec2 p=vec2(px.x-centre.x,centre.y-px.y);
  // Straight above the centre some graphics chips cannot tell the angle.
  if(abs(p.x)<.001)p.x=.001;
  float r=length(p),angle=atan(p.y,-p.x),aa=.5/scale,h=width*.5;
  if(angle<-PI*.5)angle+=2.*PI;
  float d=angle-PI*sun;
  float fan=exp(-d*d*9.)+.38*exp(-(d-1.55)*(d-1.55)*7.)+.38*exp(-(d+1.55)*(d+1.55)*7.);
  float grain=noise(r*2.6,7.)*.6+noise(r*7.1,7.)*.4;
  vec3 c=ground;
  float cover=0.;
  for(int i=0;i<count;i++){
    float R=radius-float(i)*pitch;
    if(abs(r-R)>pitch*2.5&&p.y>0.)continue;
    // The groove the arc lies in.
    float edge=arc(p,angle,R,1.,h),groove=smoothstep(aa,-aa,edge);
    if(groove>0.){
      // Only shade, so that the light over the page goes through it.
      float depth=smoothstep(0.,-8.,edge),bed=light?mix(.87,.925,depth):mix(.40,.58,depth);
      bed=mix(1.,bed+(light?.02:.05)*fan*grain*depth,groove);
      c*=bed;
      cover=1.-(1.-cover)*bed;
    }
    float v=level[i],lit=shown[i],dist=arc(p,angle,R,v,h),fill=smoothstep(aa,-aa,dist);
    float along=clamp(angle/(PI*max(v,.0001)),0.,1.);
    if(v<.02)along=.6;
    // What it gives to, or takes from, the ground beside it.
    if(light){
      float shade=1.-.10*lit*exp(-max(dist,0.)/(pitch*.17))*(1.-fill);
      c*=shade;
      cover=1.-(1.-cover)*shade;
    }
    else c+=colour[i]*.035*lit*exp(-max(dist,0.)/(pitch*.24))*(1.-fill)*along;
    if(fill>0.){
      float u=(r-R)/h,round=sqrt(max(0.,1.-u*u*.92));
      vec3 pale=mix(colour[i],vec3(1.),.4);
      vec3 deep=light?mix(colour[i],vec3(1.),.42):colour[i]*.10+ground*.5;
      vec3 b=mix(deep,colour[i],smoothstep(0.,1.,pow(along,.8)));
      b*=mix(.80,1.06,round)*(1.+.10*u)*(1.+(grain-.5)*.10);
      b+=(light?.26:.40)*fan*mix(colour[i],vec3(1.),.55)*(.5+.5*grain)*mix(.35,1.,along)*mix(.6,1.,round);
      b+=smoothstep(-1.6,-.2,dist)*(light?.10:.22)*pale*smoothstep(-.4,.9,u)*mix(.25,1.,along);
      c=mix(c,mix(light?ground*.88:ground*1.6+.006,b,lit),fill);
      cover=mix(cover,1.,fill);
    }
  }
  result=over(c,cover,ground);
}`;

export class ArcPainter extends Painter {
  constructor(canvas: HTMLCanvasElement) {
    super(canvas, fragment);
  }
  set(plan: Plan) {
    const { gl, at } = this;
    this.prepare(plan);
    gl.uniform2f(at.centre, plan.x, plan.y);
    gl.uniform1f(at.radius, plan.radius);
    gl.uniform1f(at.pitch, plan.pitch);
    gl.uniform1f(at.width, plan.pitch * band);
    gl.uniform1i(at.count, Math.min(most, plan.colours.length));
    if (plan.colours.length) gl.uniform3fv(at.colour, plan.colours.slice(0, most).flat());
  }
  paint(levels: number[], shown: number[], sun: number) {
    const { gl, at } = this;
    if (levels.length) {
      gl.uniform1fv(at.level, levels.slice(0, most));
      gl.uniform1fv(at.shown, shown.slice(0, most));
    }
    gl.uniform1f(at.sun, sun);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
}
