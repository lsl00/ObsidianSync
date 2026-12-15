export type HttpResponse = Pick<Response, "status" | "text" | "arrayBuffer"> & {
  etag: string | null;
  lastModified: string | null;
  contentLength: string | null;
};

interface IncomingMessage {
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
  on(event: "data", listener: (chunk: Uint8Array) => void): void;
  once(event: "end" | "aborted", listener: () => void): void;
  once(event: "error", listener: (error: Error) => void): void;
}

interface ClientRequest {
  once(event: "response", listener: (response: IncomingMessage) => void): void;
  once(event: "error", listener: (error: Error) => void): void;
  once(event: "abort", listener: () => void): void;
  end(body?: string | Uint8Array): void;
}

export interface DesktopNet {
  request(options: { url: string; method: string; headers: Record<string, string>;
    credentials: "omit"; redirect: "error" }): ClientRequest;
}

export function desktopRequest(net: DesktopNet, url: string, method: string, headers: Record<string, string>,
  body?: string | ArrayBuffer): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    const request = net.request({
      url, method, headers: { "Cache-Control": "no-cache, no-store", ...headers },
      credentials: "omit", redirect: "error",
    });
    const aborted = () => reject(new Error("HTTP request aborted"));
    request.once("error", reject);
    request.once("abort", aborted);
    request.once("response", response => {
      const status = response.statusCode;
      // Read only the headers used by WebDAV. Other values may contain raw Unicode.
      const headers = response.headers;
      const header = (name: string) => typeof headers[name] === "string" ? headers[name] : null;
      const etag = header("etag");
      const lastModified = header("last-modified");
      const contentLength = header("content-length");
      const chunks: Uint8Array[] = [];
      let length = 0;
      response.once("error", reject);
      response.once("aborted", aborted);
      const readBytes = () => {
        const bytes = new Uint8Array(length);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
        return bytes;
      };
      response.once("end", () => {
        resolve({
          status,
          etag, lastModified, contentLength,
          text: async () => new TextDecoder().decode(readBytes()),
          arrayBuffer: async () => readBytes().buffer,
        });
      });
      response.on("data", chunk => {
        chunks.push(chunk);
        length += chunk.byteLength;
      });
    });
    request.end(body instanceof ArrayBuffer ? new Uint8Array(body) : body);
  });
}
