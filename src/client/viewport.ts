export function viewportSize(): { width: number; height: number } {
  const visual = window.visualViewport;
  const height = visual && visual.scale <= 1.01 && visual.height > 0
    ? Math.min(window.innerHeight, visual.height) : window.innerHeight;
  return { width: window.innerWidth, height: Math.floor(height) };
}

export function trackViewport(): () => void {
  // Always sync --visual-height so iOS WebViews where 100dvh exceeds the iframe/sheet cannot crop the bottom.
  document.documentElement.style.removeProperty('--app-height');
  let frame = 0;
  const update = (): void => {
    const { height } = viewportSize();
    if (height > 0) document.documentElement.style.setProperty('--visual-height', `${height}px`);
    else document.documentElement.style.removeProperty('--visual-height');
    document.documentElement.toggleAttribute('data-compact-height', height <= 740);
  };
  const schedule = (): void => {
    update();
    window.cancelAnimationFrame(frame);
    frame = window.requestAnimationFrame(update);
  };
  window.addEventListener('resize', schedule);
  window.addEventListener('orientationchange', schedule);
  window.addEventListener('pageshow', schedule);
  window.addEventListener('focus', schedule);
  window.visualViewport?.addEventListener('resize', schedule);
  window.visualViewport?.addEventListener('scroll', schedule);
  update();
  return () => {
    window.cancelAnimationFrame(frame);
    window.removeEventListener('resize', schedule);
    window.removeEventListener('orientationchange', schedule);
    window.removeEventListener('pageshow', schedule);
    window.removeEventListener('focus', schedule);
    window.visualViewport?.removeEventListener('resize', schedule);
    window.visualViewport?.removeEventListener('scroll', schedule);
  };
}
