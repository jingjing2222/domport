import assert from 'node:assert/strict'

// The Android scroll control has no keyboard, resize or navigation between
// these frames. All rectangles and tap centres are in physical screen pixels.
export function assertScrollWindow({width,height,page},selector,initial) {
  assert(selector==='#top'||selector==='#end')
  const {window,host}=page?.androidBounds??{}
  assert([window,host].every(r=>Array.isArray(r)&&r.length===4))
  const [left,top,right,bottom]=host
  const [l,t,r,b]=window
  const {x,y,w,h,cx,cy,attached,visible}=page?.nodes?.[selector]?.native??{}
  assert([...window,...host,width,height,x,y,w,h,cx,cy,x+w,y+h].every(Number.isSafeInteger))
  assert(width>0&&height>0&&width===right-left&&height===bottom-top)
  assert(l<=left&&t<=top&&right<=r&&bottom<=b,
    'Android document viewport '+host+' exceeds visible window '+window)
  if (initial) assert.deepEqual(page.androidBounds,initial)
  assert(attached===true&&visible===true&&w>0&&h>0)
  assert(Math.max(left,x)<=cx&&cx<Math.min(right,x+w))
  assert(Math.max(top,y)<=cy&&cy<Math.min(bottom,y+h))
  return page.androidBounds
}
