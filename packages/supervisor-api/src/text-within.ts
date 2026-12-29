export const textWithin = async (limit: number, request: Request): Promise<string | null> => {
  if (Number(request.headers.get("content-length")) > limit) return null;
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  for await (const chunk of request.body ?? []) {
    bytes += chunk.byteLength;
    if (bytes > limit) return null;
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
};
