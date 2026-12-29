// Talks to the private repair service (repair/server.py).
export class RepairError extends Error {}

// `action` is repair, edit, inspect, about or page. Returns the answer, plus the file it made, if any.
export async function callRepair(serviceUrl, action, pdf, options = {}, timeoutMs = 280_000) {
  let response, body;
  try {
    // One line of JSON, then the file: the same both ways.
    response = await fetch(`${serviceUrl}/${action}`, {
      method: 'POST',
      body: Buffer.concat([Buffer.from(`${JSON.stringify(options)}\n`), pdf]),
      signal: AbortSignal.timeout(timeoutMs),
    });
    body = Buffer.from(await response.arrayBuffer());
  } catch (error) {
    console.error('Repair request failed:', error.cause ?? error);
    throw new RepairError(error.name === 'TimeoutError'
      ? 'The repair took too long and was stopped.'
      : 'Repairing isn’t available right now. Try again in a moment.');
  }
  const end = body.indexOf('\n');
  const result = JSON.parse(body.subarray(0, end));
  if (!response.ok) throw new RepairError(result.error);
  return { ...result, file: body.subarray(end + 1) };
}
