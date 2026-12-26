/**
 * Motion preferences for programmatic scrolling.
 *
 * The CSS `prefers-reduced-motion` block in index.css stops animations and CSS
 * smooth scrolling, but it cannot change `scrollIntoView({ behavior: 'smooth' })`
 * calls in JS. Every JS scroll site asks here instead of hard-coding `'smooth'`.
 */

/** True when the user asked the system for reduced motion; false without matchMedia. */
export function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  )
}

/** Scroll behaviour for JS scrolling: instant when reduced motion is requested.
 *
 * `instant`, not `auto`: `auto` would delegate to the CSS `scroll-behavior`
 * property, so `instant` makes the reduced-motion guarantee hold on its own.
 */
export function scrollBehavior(): ScrollBehavior {
  return prefersReducedMotion() ? 'instant' : 'smooth'
}

/** `scrollIntoView` that honours reduced motion; the element may be null. */
export function scrollToElement(
  el: Element | null | undefined,
  options: Omit<ScrollIntoViewOptions, 'behavior'> = {},
): void {
  el?.scrollIntoView({ ...options, behavior: scrollBehavior() })
}
