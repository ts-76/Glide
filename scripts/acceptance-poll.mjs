/** Poll through transient execution-context loss while Vite reloads the preview. */
export async function pollPreview(read, matches, { timeout = 10000, interval = 50 } = {}) {
  const deadline = Date.now() + timeout;
  let actual;
  let sampled = false;
  let navigationError;
  do {
    try {
      actual = await read();
      sampled = true;
      if (matches(actual)) return actual;
    } catch (error) {
      if (!/Execution context was destroyed|Cannot find context with specified id/i.test(error.message)) throw error;
      navigationError = error;
    }
    if (Date.now() >= deadline) break;
    await new Promise(resolve => setTimeout(resolve, interval));
  } while (Date.now() < deadline);
  if (!sampled && navigationError) throw navigationError;
  return actual;
}
