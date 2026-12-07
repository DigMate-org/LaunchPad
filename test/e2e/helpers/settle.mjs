// Deterministic browser frame synchronization helpers for E2E tests (replacing fixed sleeps).
export async function nextFrames(page, frames = 2) {
  await page.evaluate(count => new Promise(resolve => {
    let remaining = count;
    const step = () => {
      if (--remaining <= 0) resolve();
      else requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }), frames);
}
