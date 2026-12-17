import http from "http";
import https from "https";
import { HttpsProxyAgent } from "https-proxy-agent";

export interface HttpResponse {
  status: number;
  ok: boolean;
  text: string;
}

// An HTTPS request that goes through HTTPS_PROXY when it is set, as the
// deployed bot must. Node's built-in fetch ignores that variable. `direct`
// skips the proxy, for services on our own network such as the worker,
// which may also be plain HTTP.
export function httpRequest(
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    timeoutMs: number;
    direct?: boolean;
  },
): Promise<HttpResponse> {
  const secure = url.startsWith("https:");
  if (!secure && !init.direct) {
    return Promise.reject(new Error(`Refusing plain HTTP to ${url}`));
  }
  const proxy =
    secure && !init.direct
      ? process.env.HTTPS_PROXY || process.env.https_proxy
      : undefined;
  const transport = secure ? https : http;
  return new Promise((resolve, reject) => {
    const request = transport.request(
      url,
      {
        method: init.method,
        headers: {
          ...init.headers,
          ...(init.body !== undefined && {
            "Content-Length": Buffer.byteLength(init.body).toString(),
          }),
        },
        ...(proxy && { agent: new HttpsProxyAgent(proxy) }),
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          const status = response.statusCode ?? 0;
          resolve({
            status,
            ok: status >= 200 && status < 300,
            text: Buffer.concat(chunks).toString("utf-8"),
          });
        });
        response.on("error", reject);
      },
    );
    request.setTimeout(init.timeoutMs, () => {
      request.destroy(new Error(`Timed out after ${init.timeoutMs} ms: ${url}`));
    });
    request.on("error", reject);
    if (init.body !== undefined) {
      request.write(init.body);
    }
    request.end();
  });
}
