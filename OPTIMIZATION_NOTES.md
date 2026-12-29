# MUSICA v1.5 — Performance & Glass Stability

## High-confidence fixes

### 1. Prevent invalid callbacks from entering the glass render loop
`UiUiSpring.animate()` previously called `LiquidGlassHQ.animateGlass()` with no
argument on every animation frame. The public API forwards its argument to the
engine's `animate(callback)` method, which stores it in a Set and invokes it as a
function during rendering. An undefined callback can throw and interrupt the
glass render loop.

The spring driver now calls `engine.wake()` instead. This keeps the renderer
awake while the spring is active without registering an invalid callback or
forcing a full invalidation/re-walk on every spring frame.

### 2. Keep CSS fallback active until WebGL actually draws again
The WebGL context-restored callback previously removed `no-webgl-glass`
immediately after rebuilding GPU resources. Resource reconstruction is not the
same as a successful rendered frame.

That premature class removal is removed. The renderer's existing successful
draw path is responsible for removing `no-webgl-glass` only after `draw()`
returns success with visible surfaces. This avoids a blank/partially restored
glass state during context recovery.

### 3. PWA cache/version update
- Bumped CSS/JS asset query versions to `1.5`.
- Changed the Service Worker cache name to a unique v1.5 cache.
- This forces installed PWAs to fetch the updated shell instead of silently
  reusing stale app assets.

## Deliberately not changed
- WebGL shader code and glass materials/presets.
- `preserveDrawingBuffer`: the renderer uses its WebGL canvas as a source for
  2D surface copies; changing this without device testing could break output.
- Glass surface geometry, tab bar layout, colors, and animations.
- General CSS blur strengths, to avoid changing the approved visual design.

## Validation
- `node --check` passed for app.js, glass-engine.js, and sw.js.
- Static assertions confirmed the invalid no-argument `animateGlass()` call
  and premature context-restored fallback removal are absent.
- Real iPhone Safari/PWA testing is still required for GPU memory, context loss,
  long-session stability, and frame pacing.
