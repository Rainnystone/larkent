import type { UserImFailureReason } from "./types";

const TOKEN = new URLSearchParams(location.search).get("token") ?? "";

export class ApiRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly reason?: UserImFailureReason,
  ) {
    super(message);
    this.name = "ApiRequestError";
  }
}

export async function api<T = unknown>(path: string, opts: RequestInit = {}): Promise<T> {
  const res = await fetch(path, {
    ...opts,
    headers: {
      "x-ui-token": TOKEN,
      "content-type": "application/json",
      ...(opts.headers ?? {}),
    },
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    throw new ApiRequestError(
      (data.error as string) || `HTTP ${res.status}`,
      res.status,
      data.reason === "reauth" || data.reason === "scope" ? data.reason : undefined,
    );
  }
  return data as T;
}

export const apiGet = <T = unknown>(path: string) => api<T>(path);
export const apiPost = <T = unknown>(path: string, body: unknown) =>
  api<T>(path, { method: "POST", body: JSON.stringify(body) });
