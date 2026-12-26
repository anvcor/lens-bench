// Editable WGSL for the static site and the embedded Worker. No build step.
var SPOT_GPU_SOURCE = /* wgsl */ `
// One invocation owns a pupil cell from sampling through image projection.
// No intermediate ray cache, atomic job lists or indirect dispatch per slice.
struct Params { count:u32, ns:u32, zImg:f32, wavelengthIndex:u32 }
@group(0) @binding(0) var<storage,read> offsets:array<u32>;
@group(0) @binding(1) var<storage,read> surfaces:array<f32>;
@group(0) @binding(3) var<storage,read_write> results:array<vec4f>;
@group(0) @binding(4) var<uniform> cfg:Params;
fn at(s:u32, i:u32)->f32 { return surfaces[s+i]; }
fn finite(x:f32)->bool { return abs(x)<=3.402823466e38; }
// FMA keeps the product's rounding remainder in a difference of products.
fn differenceOfProducts(a:f32,b:f32,c:f32,d:f32)->f32 {
  let cd=c*d;
  return fma(a,b,-cd)+fma(-c,d,cd);
}
struct GenParams {
  grid:vec4u,      // side, seed, flags(tab=1,aim=2,finite=4,ellipse=8,chief=16), stop
  field:vec4f,     // sin(theta), cos(theta), zEP, zObj
  geometry:vec4f,  // zStart, span, sdStop, epd
  aim:vec4f,       // pupilMag, chief ex, chief ey, finite-difference step
  jac:vec4f,       // dStopX/dEx, dStopX/dEy, dStopY/dEx, dStopY/dEy
  ellipse:vec4f,   // cx, cy, ax, ay
  affineX:vec4f,   // A0, A1, A2, reserved
  affineY:vec4f    // B0, B1, B2, reserved
}

struct OpticalTask { config:Params, generation:GenParams, buffers:vec4u }
@group(0) @binding(5) var<storage,read> tasks:array<OpticalTask>;
@group(0) @binding(6) var<storage,read> aimNodes:array<vec4f>;
var<private> task:OpticalTask;
fn aimNodeValue(i:u32)->vec4f { return aimNodes[task.buffers.y+i]; }
struct LaunchRay { p:vec3f, v:vec3f }
struct AimResult { q:vec2f, ok:bool }
struct TraceState { p:vec3f, v:vec3f, ok:bool }

// Same tangent-plane construction as OPT.leanStep. Keep z relative to each
// vertex, not the distant object. A normal is needed only for refraction.
// Aperture misses and TIR are real misses. Unsupported intersections are
// distinguished so the host can repeat the calculation in double precision.
var<private> uncertain:bool;
fn traceOptics(p0:vec3f,v0:vec3f,nEnd:u32,checkAp:bool)->TraceState {
  var p=p0; var v=v0;
  for(var i=0u;i<nEnd;i++) {
    let s=offsets[task.buffers.x+i];
    let c=at(s,0u); let k=at(s,1u); let mu=at(s,4u);
    let ap=at(s,3u); let na=u32(at(s,5u));
    let along=(at(s,2u)-p.z)/v.z;
    let l=fma(vec2f(along),v.xy,p.xy);
    let g=c*dot(l,v.xy)-v.z;
    let h=c*dot(l,l);
    let disc=g*g-c*h*(1.0+k*v.z*v.z);
    let simple=na==0u && k==0.0;
    if(v.z<0.17364818 || g>=0.0 || disc<0.0) {
      if(checkAp && (!simple || g>=0.0 || v.z<0.17364818 || disc > -2e-6)) { uncertain=true; }
      return TraceState(p,v,false);
    }
    var ci=sqrt(disc);
    var t=h/(ci-g);
    p=fma(vec3f(t),v,vec3f(l,0.0));
    var normal=vec3f(-c*p.xy,1.0-c*p.z);
    if(!simple) {
      // Horner with power-of-two normalization for the even asphere terms.
      let scale=at(s,6u); let invScale2=1.0/(scale*scale);
      var converged=false;
      for(var it=0u;it<8u;it++) {
        let r2=dot(p.xy,p.xy); let rho2=r2*invScale2;
        let rad=1.0-(1.0+k)*c*c*r2;
        if(rad<=0.0) { break; }
        let sq=sqrt(rad);
        var poly=vec2f(0.0);
        for(var j=na;j>0u;j--) {
          let a=at(s,6u+j);
          poly=fma(poly,vec2f(rho2),vec2f(a,a*f32(2u+2u*j)));
        }
        let e=c/sq+rho2*poly.y*invScale2;
        let err=p.z-(c*r2/(1.0+sq)+rho2*rho2*poly.x);
        // f32 may oscillate between adjacent roots. Keep a close last
        // iterate only provisionally: CPU must verify this exact cell.
        let tol=4.7683716e-7*(1.0+abs(p.z));
        let marginal=it==7u && abs(err)>tol && abs(err)<=2.0*tol;
        if(abs(err)<=tol || marginal) {
          if(marginal && checkAp) { uncertain=true; }
          normal=normalize(vec3f(-e*p.xy,1.0)); ci=dot(v,normal);
          converged=true; break;
        }
        t-=err/(v.z-e*dot(p.xy,v.xy));
        p=fma(vec3f(t),v,vec3f(l,0.0));
      }
      if(!converged) { if(checkAp) { uncertain=true; } return TraceState(p,v,false); }
    }
    if(checkAp && ap>=0.0) {
      let r2=dot(p.xy,p.xy);
      if(abs(r2-ap)<=2e-6*ap) { uncertain=true; }
      if(r2>ap) { return TraceState(p,v,false); }
    }
    let sinT2=mu*mu*(1.0-ci*ci);
    if(checkAp && abs(sinT2-1.0)<2e-6) { uncertain=true; }
    if(sinT2>1.0) { return TraceState(p,v,false); }
    // Rationalize cos(T) - mu*cos(I) to avoid cancellation at small
    // index steps. Reconstruct forward z, avoiding repeated length error.
    if(ci<=0.0 || normal.z<=0.0) {
      if(checkAp) { uncertain=true; }
      return TraceState(p,v,false);
    }
    if(mu!=1.0) {
      let factor=(1.0-mu*mu)/(sqrt(1.0-sinT2)+mu*ci);
      v=fma(vec3f(mu),v,normal*factor);
      if(v.z<0.17364818) {
        if(checkAp) { uncertain=true; }
        return TraceState(p,v,false);
      }
      v.z=sqrt(max(0.0,1.0-dot(v.xy,v.xy)));
    }
  }
  return TraceState(p,v,true);
}
fn mulberryAt(index:u32)->u32 {
  let state=task.generation.grid.y+0x6D2B79F5u*(index+1u);
  var t=(state^(state>>15u))*(1u|state);
  t^=t+(t^(t>>7u))*(61u|t);
  return t^(t>>14u);
}
fn multiply32(a:u32,b:u32)->vec2u {
  let a0=a&65535u; let a1=a>>16u; let b0=b&65535u; let b1=b>>16u;
  let w0=a0*b0; let t=a1*b0+(w0>>16u); let w1=t&65535u; let w2=t>>16u;
  let t2=a0*b1+w1;
  return vec2u((t2<<16u)|(w0&65535u),a1*b1+w2+(t2>>16u));
}
fn add96(a:vec3u,b:vec3u)->vec3u {
  let lo=a.x+b.x; let carry=select(0u,1u,lo<a.x);
  let mid=a.y+b.y; let hi=a.z+b.z+select(0u,1u,mid<a.y);
  let carried=mid+carry;
  return vec3u(lo,carried,hi+select(0u,1u,carried<mid));
}
fn sampleNumerator(cell:u32,random:u32,side:u32)->vec2u {
  let lo=random<<1u; let hi=2*i32(cell)-i32(side)+i32(random>>31u);
  if(hi<0) { return vec2u(0u-lo,u32(-hi)-select(1u,0u,lo==0u)); }
  return vec2u(lo,u32(hi));
}
fn squareCoordinate(v:vec2u)->vec3u {
  let low=multiply32(v.x,v.x); let cross=multiply32(v.x,v.y);
  return add96(vec3u(low,0u),vec3u(0u,cross.x<<1u,(cross.y<<1u)|(cross.x>>31u)))+vec3u(0u,0u,v.y*v.y);
}
fn insideSampleCircle(i:u32,j:u32,ru:u32,rv:u32,uv:vec2f)->bool {
  let radius2=dot(uv,uv);
  if(abs(radius2-1.0)>2e-6) { return radius2<=1.0; }
  // Each coordinate is an exact integer divided by side*2^32. At the
  // boundary, compare 96-bit integer squares so converting the random
  // numbers to f32 cannot change the count of sampled pupil cells.
  let x=sampleNumerator(i,ru,task.generation.grid.x); let y=sampleNumerator(j,rv,task.generation.grid.x);
  let sum=add96(squareCoordinate(x),squareCoordinate(y)); let limit=task.generation.grid.x*task.generation.grid.x;
  return sum.z<limit||(sum.z==limit&&sum.y==0u&&sum.x==0u);
}

fn launchGenerated(q:vec2f)->LaunchRay {
  let field=task.generation.field;
  var v=vec3f(0.0,field.xy);
  if((task.generation.grid.z & 4u)!=0u) {
    let slope=q/(field.z-field.w);
    v=normalize(vec3f(slope.x,slope.y+field.x/field.y,1.0));
  }
  return LaunchRay(vec3f(q,field.z),v);
}
fn stopHit(q:vec2f)->AimResult {
  let ray=launchGenerated(q);
  let t=traceOptics(ray.p,ray.v,min(task.generation.grid.w+1u,task.config.ns),false);
  let valid=t.ok&&finite(t.p.x)&&finite(t.p.y);
  return AimResult(t.p.xy,valid);
}
fn affinePupil(uv:vec2f)->vec2f {
  return vec2f(fma(task.generation.affineX.y,uv.x,fma(task.generation.affineX.z,uv.y,task.generation.affineX.x)),
               fma(task.generation.affineY.y,uv.x,fma(task.generation.affineY.z,uv.y,task.generation.affineY.x)));
}
fn pupilGuess(uv:vec2f)->AimResult {
  if((task.generation.grid.z&1u)==0u) { return AimResult(vec2f(0.0),false); }
  let radius=min(1.0,length(uv));
  // atan2(0,0) is outside WGSL's defined domain. The duplicated centre
  // nodes represent a single point, so its angular coordinate is exactly 0.
  var phi=0.0;
  if(radius>0.0) { phi=atan2(uv.y,uv.x); }
  if(phi<0.0) { phi+=6.283185307179586; }
  let fr=radius*8.0; let ring=min(u32(floor(fr)),7u); let a=fr-f32(ring);
  let fp=phi*(24.0/6.283185307179586); let angle=u32(floor(fp)); let b=fp-f32(angle);
  let j0=angle%24u; let j1=(j0+1u)%24u;
  let indices=array<u32,4>(ring*24u+j0,ring*24u+j1,(ring+1u)*24u+j0,(ring+1u)*24u+j1);
  let weights=array<f32,4>((1.0-a)*(1.0-b),(1.0-a)*b,a*(1.0-b),a*b);
  var residual=vec2f(0.0);
  for(var i=0u;i<4u;i++) {
    let node=aimNodeValue(indices[i]);
    // Only complete cells are interpolated; other cells use ordinary aiming.
    if(node.z==0.0) { return AimResult(vec2f(0.0),false); }
    residual+=weights[i]*node.xy;
  }
  return AimResult(affinePupil(uv)+residual,true);
}
fn aimCorrection(j:vec4f,g:vec2f)->AimResult {
  let det=differenceOfProducts(j.x,j.w,j.y,j.z);
  if(!finite(det)||abs(det)<1e-14) { return AimResult(vec2f(0.0),false); }
  let d=vec2f(differenceOfProducts(j.y,g.y,g.x,j.w),differenceOfProducts(j.z,g.x,j.x,g.y))/det;
  return AimResult(d,finite(d.x)&&finite(d.y));
}
// Match OPT.aim: undamped Newton with the same two deterministic seeds.
// Keep f32-stable arithmetic in aimCorrection and the optical tracer.
// Each iteration traces the current ray and, only when a finite-difference
// Jacobian is required, the +x then +y probes, all through one tracer call
// site. The residual tests between the current trace and the probes, the
// probe offsets and the Jacobian arithmetic are unchanged.
fn aimNewton(seed:vec2f,stopGoal:vec2f,useReference:bool)->AimResult {
  let scl=max(1.0,select(0.5*task.generation.geometry.w,task.generation.geometry.z,task.generation.geometry.z>0.0));
  let tolerance2=1e-12*scl*scl; let acceptable2=1e-8*scl*scl;
  var q=seed;
  for(var iteration=0u;iteration<14u;iteration++) {
    let probe=max(1e-4,task.generation.aim.w);
    let estimate=!useReference||iteration>=4u;
    var current=AimResult(vec2f(0.0),false); var error=vec2f(0.0); var e2=0.0;
    var hx=AimResult(vec2f(0.0),false); var hy=AimResult(vec2f(0.0),false);
    for(var sample=0u;sample<3u;sample++) {
      var point=q;
      if(sample==1u) { point=q+vec2f(probe,0.0); } else if(sample==2u) { point=q+vec2f(0.0,probe); }
      let hit=stopHit(point);
      if(sample==0u) {
        current=hit;
        if(!current.ok) { return AimResult(q,false); }
        error=current.q-stopGoal; e2=dot(error,error);
        if(e2<tolerance2) { return AimResult(q,true); }
        if(!estimate) { break; }
      } else if(sample==1u) { hx=hit; } else { hy=hit; }
    }
    var jac=task.generation.jac;
    if(estimate) {
      if(!hx.ok||!hy.ok) { return AimResult(q,false); }
      let jx=(hx.q-current.q)/probe; let jy=(hy.q-current.q)/probe;
      jac=vec4f(jx.x,jy.x,jx.y,jy.y);
    }
    let correction=aimCorrection(jac,error);
    if(!correction.ok) { return AimResult(q,false); }
    let delta=correction.q;
    q+=delta;
    // Like the CPU, only a negligible Newton step permits the looser residual.
    if(dot(delta,delta)<1e-16) { return AimResult(q,e2<acceptable2); }
  }
  return AimResult(q,false);
}
fn aimGenerated(uv:vec2f)->AimResult {
  let stopGoal=uv*(task.generation.geometry.z*0.9995);
  let hasReference=(task.generation.grid.z&16u)!=0u;
  let mag=select(1.0,task.generation.aim.x,abs(task.generation.aim.x)>1e-9);
  let paraxial=stopGoal/mag;
  var predicted=paraxial;
  if(hasReference) {
    let step=aimCorrection(task.generation.jac,-stopGoal);
    if(step.ok) { predicted=task.generation.aim.yz+step.q; }
  }
  // One solver call site: the reference-seeded attempt first, then the
  // paraxial retry only when a reference existed and the first attempt
  // failed. The attempt count depends on hasReference, so it is not a
  // compile-time constant for the backend's loop unroller.
  let attempts=select(1u,2u,hasReference);
  var seed=predicted; var useReference=hasReference;
  var solution=AimResult(vec2f(0.0),false);
  for(var attempt=0u;attempt<attempts;attempt++) {
    solution=aimNewton(seed,stopGoal,useReference);
    if(solution.ok) { break; }
    seed=paraxial; useReference=false;
  }
  return solution;
}
struct SampleCell { uv:vec2f, status:f32 }
fn sampleCell(cell:u32)->SampleCell {
  let side=task.generation.grid.x; let i=cell/side; let j=cell%side;
  let rawU=mulberryAt(2u*cell); let rawV=mulberryAt(2u*cell+1u);
  let ru=f32(rawU)*(1.0/4294967296.0);
  let rv=f32(rawV)*(1.0/4294967296.0);
  let uv=vec2f(-1.0)+(vec2f(f32(i),f32(j))+vec2f(ru,rv))*(2.0/f32(side));
  if(!insideSampleCircle(i,j,rawU,rawV,uv)) { return SampleCell(uv,-1.0); }
  if((task.generation.grid.z&8u)!=0u) {
    let ell=(uv-task.generation.ellipse.xy)/task.generation.ellipse.zw;
    if(abs(dot(ell,ell)-1.0)<2e-6) { uncertain=true; }
    if(dot(ell,ell)>1.0) { return SampleCell(uv,-2.0); }
  }
  return SampleCell(uv,1.0);
}

fn traceCell(cell:u32)->vec3f {
  let sample=sampleCell(cell);
  if(sample.status<0.0) { return vec3f(0.0,0.0,sample.status); }
  var q=sample.uv*(task.generation.geometry.w*0.5*0.9995);
  if((task.generation.grid.z&2u)!=0u) {
    var guess=pupilGuess(sample.uv);
    if(!guess.ok) { guess=aimGenerated(sample.uv); }
    if(!guess.ok) { return vec3f(0.0); }
    q=guess.q;
  }
  let ray=launchGenerated(q);
  let traced=traceOptics(ray.p,ray.v,task.config.ns,true);
  if(traced.ok && abs(traced.v.z)>=1e-12) {
    let xy=fma(vec2f((task.config.zImg-traced.p.z)/traced.v.z),traced.v.xy,traced.p.xy);
    if(finite(xy.x)&&finite(xy.y)) { return vec3f(xy,1.0); }
    uncertain=true;
  }
  return vec3f(0.0);
}
// Only cell indices cross the bus. The CPU replaces ambiguous hits and
// misses before reduction, so both the statistics and the image see them.
struct Review { count:atomic<u32>, cells:array<u32,1024> }
@group(0) @binding(17) var<storage,read_write> review:array<Review>;
@compute @workgroup_size(64)
fn traceSpot(@builtin(global_invocation_id) gid:vec3u) {
  task=tasks[gid.y];
  let cell=gid.x;
  if(cell>=task.config.count) { return; }
  let result=traceCell(cell);
  results[task.buffers.z+cell]=vec4f(result,0.0);
  if(uncertain) {
    let field=task.buffers.w;
    let item=atomicAdd(&review[field].count,1u);
    if(item<1024u) { review[field].cells[item]=task.config.wavelengthIndex*task.config.count+cell; }
  }
}

// GPU-resident spot statistics and rasterization. Inputs remain on the GPU.
struct PostParams { grid:vec4u, center:vec4f, raster:vec4f, extra:vec4u }
// grid: partial offset, groups/grid, wavelengths, primary wavelength
// center: chief x high, y high, x low, y low
// raster: reserved, image width, point offset, pupil side
// extra: field, number of fields, wavelength, focus-row flag
@group(0) @binding(10) var<uniform> post:PostParams;
@group(0) @binding(11) var<storage,read_write> postPartials:array<vec4f>;
@group(0) @binding(12) var<storage,read_write> postStats:array<vec4f>;
@group(0) @binding(13) var<storage,read_write> postPixels:array<atomic<u32>>;
@group(0) @binding(14) var<storage,read_write> postRgb:array<f32>;
@group(0) @binding(15) var<storage,read> postColors:array<vec4f>;
@group(0) @binding(16) var<storage,read_write> probes:array<vec4f>;
var<workgroup> postA:array<vec4f,256>;
var<workgroup> postB:array<vec4f,256>;
// Chan pairwise merge: mean and centered M2, never large raw moments.
fn postMoments(a:vec4f,b:vec4f)->vec4f {
  if(a.w==0.0) { return b; } if(b.w==0.0) { return a; }
  let n=a.w+b.w; let delta=b.xy-a.xy;
  let mean=fma(delta,vec2f(b.w/n),a.xy);
  let m2=a.z+b.z+dot(delta,delta)*(a.w*b.w/n);
  return vec4f(mean,m2,n);
}
// w = wavelength * count + cell + 1 of the farthest point.
fn postMerge(a:vec4f,b:vec4f)->vec4f {
  let winner=select(a.w,b.w,b.x>a.x);
  return vec4f(max(a.x,b.x),a.yz+b.yz,winner);
}
@compute @workgroup_size(256)
fn reduceSpot(@builtin(local_invocation_index) lane:u32,@builtin(workgroup_id) block:vec3u) {
  let cell=block.x*256u+lane;
  // 8x8 stratified probes from the actual traced grid, not a second simulation.
  if(block.x==0u && lane<64u) {
    let side=u32(post.raster.w);
    let x=((2u*(lane/8u)+1u)*side)/16u; let y=((2u*(lane%8u)+1u)*side)/16u;
    let index=x*side+y;
    probes[(post.grid.x/post.grid.y)*64u+lane]=vec4f(results[index+u32(post.raster.z)].xyz,f32(index));
  }
  var a=vec4f(0.0); var b=vec4f(0.0);
  if(cell<cfg.count) {
    let p=results[cell+u32(post.raster.z)];
    if(p.z!=-1.0) { b.y=1.0; }
    if(p.z!=-1.0&&p.z!=-2.0) { b.z=1.0; }
    if(p.z==1.0) {
      let d=(p.xy-post.center.xy)-post.center.zw;
      let r2=dot(d,d); a=vec4f(d,0.0,1.0); b.x=r2; b.w=f32(post.extra.z*cfg.count+cell+1u);
    }
  }
  postA[lane]=a; postB[lane]=b; workgroupBarrier();
  for(var step=128u;step>0u;step>>=1u) {
    if(lane<step) { postA[lane]=postMoments(postA[lane],postA[lane+step]); postB[lane]=postMerge(postB[lane],postB[lane+step]); }
    workgroupBarrier();
  }
  if(lane==0u) {
    let dest=2u*(post.grid.x+block.x);
    postPartials[dest]=postA[0]; postPartials[dest+1u]=postB[0];
  }
}
@compute @workgroup_size(64)
fn finishSpotStats(@builtin(local_invocation_index) lane:u32,@builtin(workgroup_id) block:vec3u) {
  let field=block.x;
  var a=vec4f(0.0); var b=vec4f(0.0);
  let groups=post.grid.y; let count=groups*post.grid.z;
  for(var item=lane;item<count;item+=64u) {
    let offset=2u*(field*count+item); let wavelength=item/groups;
    if(wavelength==post.grid.w) { a=postMoments(a,postPartials[offset]); b.y+=postPartials[offset+1u].y; }
    let v=postPartials[offset+1u]; b=postMerge(b,vec4f(v.x,0.0,v.zw));
  }
  // Keep the 64 local extrema. A nearly tied runner-up can be the true
  // maximum after double precision replay, especially on an axial ring.
  let candidate=(post.extra.y*post.grid.z+field)*64u+lane;
  probes[candidate]=vec4f(2000.0*sqrt(b.x),b.w,0.0,0.0);
  // Transfer only 64 centered partials per field. Merge their moments in JS f64.
  probes[candidate+post.extra.y*64u]=a;
  postB[lane]=b; workgroupBarrier();
  for(var step=32u;step>0u;step>>=1u) {
    if(lane<step) { postB[lane]=postMerge(postB[lane],postB[lane+step]); }
    workgroupBarrier();
  }
  if(lane==0u) {
    let counts=postB[0];
    postStats[field]=vec4f(2000.0*sqrt(counts.x),counts.yzw);
  }
}
fn postHalf()->f32 {
  var diameter=postStats[post.extra.x].x;
  if(post.extra.w==0u) { for(var field=0u;field<post.extra.y;field++) { diameter=max(diameter,postStats[field].x); } }
  return max(diameter*(1.12/2000.0),0.004);
}
@compute @workgroup_size(256)
fn rasterSpot(@builtin(global_invocation_id) gid:vec3u) {
  let cell=gid.x; if(cell>=cfg.count) { return; }
  let point=results[cell+u32(post.raster.z)]; if(point.z!=1.0) { return; }
  let width=u32(post.raster.y); let scale=f32(width)*0.5/postHalf();
  let d=(point.xy-post.center.xy)-post.center.zw;
  let pixel=vec2i(floor(vec2f(d.x,-d.y)*scale+f32(width)*0.5));
  if(any(pixel<vec2i(0))||any(pixel>=vec2i(i32(width)))) { return; }
  let offset=post.extra.z*width*width+u32(pixel.y)*width+u32(pixel.x);
  atomicAdd(&postPixels[offset],1u);
}
@compute @workgroup_size(256)
fn colorizeSpot(@builtin(global_invocation_id) gid:vec3u) {
  let width=u32(post.raster.y); let pixel=gid.x; if(pixel>=width*width) { return; }
  var normalization=vec3f(0.0);
  for(var li=0u;li<post.grid.z;li++) { let color=postColors[li]; normalization+=color.xyz*color.w; }
  normalization=max(normalization,vec3f(1e-6));
  var rgb=vec3f(0.0);
  for(var li=0u;li<post.grid.z;li++) {
    let color=postColors[li]; let count=f32(atomicLoad(&postPixels[li*width*width+pixel]));
    rgb+=(color.xyz*color.w/normalization)*count;
  }
  postRgb[pixel*3u]=rgb.x; postRgb[pixel*3u+1u]=rgb.y; postRgb[pixel*3u+2u]=rgb.z;
}
`;
