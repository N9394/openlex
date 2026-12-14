// Programmatic scrolling honours the operating system's reduced-motion
// setting. CSS `scroll-behavior` cannot reach an explicit
// `scrollIntoView({ behavior })`, so every smooth jump goes through here:
// `instant` when the user asked for reduced motion, smooth otherwise.
// (`instant`, not `auto`: `auto` would delegate to CSS `scroll-behavior`,
// so `instant` makes the reduced-motion guarantee hold on its own.)

export function scrollBehavior(): ScrollBehavior {
  const reduced = typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
  return reduced ? 'instant' : 'smooth'
}
