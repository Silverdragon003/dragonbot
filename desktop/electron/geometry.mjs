// All positions use Electron screen DIPs. Preserve the avatar's visual
// origin while the call dock grows; moving the dock must not save a move.
export const clamp=(n,min,max)=>Math.max(min,Math.min(max,n));
export const resetStage={size:336,opacity:100,x:null,y:null};
export const ratio=o=>o.portrait?.94:.77;
export function workArea(screen,o){
  return (Number.isFinite(o.x)&&Number.isFinite(o.y)
    ?screen.getDisplayNearestPoint({x:Math.round(o.x),y:Math.round(o.y)})
    :screen.getPrimaryDisplay()).workArea;
}
export function layout(o,area,{index=0,mode='',dock=44}={}){
  const active=mode==='active',aspect=ratio(o);
  const controls=active?clamp(Math.ceil(dock),44,328):0;
  const height=Math.max(1,Math.round(Math.min(o.size,area.width/aspect,area.height-controls)));
  const width=Math.max(1,Math.round(height*aspect));
  // The full pre-call form is scrollable, even on a short display.
  const w=Math.min(area.width,mode?Math.max(active?302:384,width+10):width);
  const h=Math.min(area.height,!mode?height:active?height+controls:Math.max(546,height+44));
  const cols=Math.max(1,Math.floor(area.width/(width+8)));
  const x=o.x??area.x+area.width-width-16-(index%cols)*(width+8);
  const y=o.y??area.y+area.height-height-4-Math.floor(index/cols)*(height+8);
  const dx=Math.round((w-width)/2);
  const bounds={
    x:clamp(Math.round(x)-dx,area.x,area.x+area.width-w),
    y:clamp(Math.round(y),area.y,area.y+area.height-h),width:w,height:h
  };
  return {bounds,dx,width,height,origin:{x:bounds.x+dx,y:bounds.y}};
}
export function resized(o,place,steps){
  const size=clamp(Math.round(o.size*1.095**steps),140,920);
  return {size,x:Math.round(place.origin.x+(place.width-size*ratio(o))/2),y:place.origin.y+place.height-size};
}
export function attention(bounds,point){
  const x=(point.x-bounds.x-bounds.width*.5)/Math.max(180,bounds.width);
  const y=(point.y-bounds.y-bounds.height*.35)/Math.max(180,bounds.height);
  if(Math.abs(x)>3.2||Math.abs(y)>3.2)return null;
  return {x:clamp(x,-1,1),y:clamp(y,-1,1)};
}
export function movement(screen,start,point){
  const area=screen.getDisplayNearestPoint(point).workArea;
  const {x,y}=start.bounds;
  const width=Math.min(start.bounds.width,area.width),height=Math.min(start.bounds.height,area.height);
  const dx=point.x-start.cursor.x,dy=point.y-start.cursor.y;
  return {moved:Math.abs(dx)+Math.abs(dy)>4,bounds:{width,height,
    x:clamp(x+dx,area.x,area.x+area.width-width),
    y:clamp(y+dy,area.y,area.y+area.height-height)}};
}
