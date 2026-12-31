import { common, Painter, type Ground, type RGB } from "./gl";
import { columns } from "./flow";
import { most } from "./shape";

/** The arcs' metal, unrolled: bands that lie on one another like dunes, under
    the same light. The heights come as a texture, one row for every edge. */
const fragment = `#version 300 es
precision highp float;
precision highp sampler2D;
out vec4 result;
uniform sampler2D edge;
uniform vec2 size;
uniform float scale,sun;
uniform bool light;
uniform int count;
uniform vec3 colour[${most}],second[${most}];
uniform float shown[${most}],strands[${most}];
uniform vec3 ground;
${common}
float at(float x,int k){
  float c=clamp(x*${columns - 1}.,0.,${columns - 1}.-.001);int i=int(c);
  return mix(texelFetch(edge,ivec2(i,k),0).r,texelFetch(edge,ivec2(i+1,k),0).r,fract(c));
}
void main(){
  vec2 px=gl_FragCoord.xy/scale;
  float x=px.x/size.x,aa=.7/scale,e=2./size.x,cover=0.;
  vec3 c=ground;
  float dx=px.x-sun*size.x;
  float beam=exp(-dx*dx/33800.)+.35*exp(-pow(dx-420.,2.)/45000.)+.35*exp(-pow(dx+420.,2.)/45000.);
  for(int i=0;i<count;i++){
    float a=at(x,i),b=at(x,i+1),t=b-a;
    if(t<.02)continue;
    float slope=((at(x+e,i)+at(x+e,i+1))-(at(x-e,i)+at(x-e,i+1)))*.25/(e*size.x);
    float n=1./sqrt(1.+slope*slope),gap=min(3.,t*n*.35)*.5;
    float low=(px.y-a)*n-gap,high=(b-px.y)*n-gap,inside=min(low,high);
    float fill=smoothstep(-aa,aa,inside),thick=max(t*n-2.*gap,.001);
    // A band that thins out to nothing takes its light with it.
    float lit=shown[i]*smoothstep(0.,2.5,t);
    vec3 k=mix(colour[i],second[i],smoothstep(0.,1.,x));
    // Straight above a steep peak the nearest edge is not the one below.
    float away=max(max(a-px.y,px.y-b)*max(n,.6),0.);
    if(light){
      float shade=1.-.05*lit*exp(-away/7.)*(1.-fill);
      c*=shade;cover=1.-(1.-cover)*shade;
    }else c+=k*.03*lit*exp(-away/9.)*(1.-fill);
    if(fill<=0.)continue;
    float u=clamp(low/thick,0.,1.),v=2.*u-1.,round=sqrt(max(0.,1.-v*v*.92));
    // Strands run along the band and close up where it narrows.
    float q=u*strands[i],fine=smoothstep(.9,.25,strands[i]/thick/scale);
    float grain=.5+fine*(noise(q,float(i)*3.+1.)*.6+noise(q*2.7,float(i)*3.+2.)*.4-.5);
    float fan=beam*clamp(1.-slope*.25,.5,1.6);
    vec3 pale=mix(k,vec3(1.),.4),deep=light?mix(k,vec3(1.),.36):k*.12+ground*.5;
    vec3 m=mix(deep,k,smoothstep(0.,1.,.25+.75*x)*(.55+.45*u));
    m*=mix(.80,1.06,round)*(1.+.10*v)*(1.+(grain-.5)*(light?.16:.5));
    m+=(light?.20:.40)*fan*mix(k,vec3(1.),.55)*(.35+.9*(grain-.2))*mix(.55,1.,x)*mix(.6,1.,round);
    m+=smoothstep(2.2,.2,high)*(light?.14:.3)*pale*mix(.55,1.,x);
    c=mix(c,mix(light?ground*.90:ground*1.7+.005,m,lit),fill);
    cover=mix(cover,1.,fill);
  }
  result=over(c,cover,ground);
}`;

export class RibbonPainter extends Painter {
  constructor(canvas: HTMLCanvasElement) {
    super(canvas, fragment);
  }
  build() {
    super.build();
    const { gl } = this;
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  }
  /** Colours from the bottom band up. */
  set(on: Ground & { colours: RGB[]; second: RGB[] }) {
    const { gl, at } = this;
    this.prepare(on);
    gl.uniform1i(at.count, Math.min(most, on.colours.length));
    if (!on.colours.length) return;
    gl.uniform3fv(at.colour, on.colours.slice(0, most).flat());
    gl.uniform3fv(at.second, on.second.slice(0, most).flat());
  }
  /** Edges in CSS pixels from the bottom, one row more than there are bands. */
  shape(edges: Float32Array<ArrayBuffer>, strands: number[]) {
    const { gl, at } = this;
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.R32F,
      columns,
      edges.length / columns,
      0,
      gl.RED,
      gl.FLOAT,
      edges,
    );
    if (strands.length) gl.uniform1fv(at.strands, strands.slice(0, most));
  }
  paint(shown: number[], sun: number) {
    const { gl, at } = this;
    if (shown.length) gl.uniform1fv(at.shown, shown.slice(0, most));
    gl.uniform1f(at.sun, sun);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
}
