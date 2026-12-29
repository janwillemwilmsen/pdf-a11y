// Talks to the private repair service (repair/server.py).
export class RepairError extends Error {}

export async function repairPdf(serviceUrl, pdf, options, timeoutMs = 280_000) {
  let response, body;
  try {
    response = await fetch(`${serviceUrl}/repair`, {
      method: 'POST',
      headers: { 'X-Options': encodeURIComponent(JSON.stringify(options)) },
      body: pdf,
      signal: AbortSignal.timeout(timeoutMs),
    });
    body = Buffer.from(await response.arrayBuffer());
  } catch (error) {
    console.error('Repair request failed:', error.cause ?? error);
    throw new RepairError(error.name === 'TimeoutError'
      ? 'The repair took too long and was stopped.'
      : 'Repairing isn’t available right now. Try again in a moment.');
  }
  // One line of JSON, then the PDF.
  const end = body.indexOf('\n');
  const result = JSON.parse(body.subarray(0, end));
  if (!response.ok) throw new RepairError(result.error);
  return { ...result, pdf: body.subarray(end + 1) };
}
